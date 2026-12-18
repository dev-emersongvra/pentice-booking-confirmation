import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  bookingSchema, deliveryTaskSchema, type Booking, type BookingDetails, type BookingInput, type DeliveryTask,
} from '../domain/booking.js';
import {
  confirmationCodeSchema, generateConfirmationCode, type CodeGenerator,
} from '../domain/confirmation-code.js';
import type { DeliveryOutcome } from '../domain/delivery.js';
import { commitJson, loadJson, MutationQueue } from './json-file.js';

const maxCodeAttempts = 100;
const stateSchema = z.strictObject({
  bookings: z.array(bookingSchema),
  outbox: z.array(deliveryTaskSchema),
});
type BookingState = z.infer<typeof stateSchema>;
type CreateResult =
  | { kind: 'created' | 'existing'; details: BookingDetails }
  | { kind: 'conflict' };

function hasMatchingTasks({ bookings, outbox }: BookingState): boolean {
  const byCode = new Map(bookings.map((booking) => [booking.confirmationCode, booking]));
  const ids = new Set(bookings.map((booking) => booking.reservationId));
  const taskCodes = new Set(outbox.map((task) => task.confirmationCode));
  return byCode.size === bookings.length && ids.size === bookings.length
    && outbox.length === bookings.length && taskCodes.size === outbox.length
    && outbox.every((task) => {
      const booking = byCode.get(task.confirmationCode);
      return task.messageId === task.confirmationCode
        && booking?.reservationId === task.reservationId && booking.guest === task.guest;
    });
}

function loadState(file: string): Promise<BookingState> {
  return loadJson(file, 'booking', { bookings: [], outbox: [] }, (value) => {
    const state = stateSchema.parse(value);
    if (!hasMatchingTasks(state)) {
      throw new Error('Bookings and outbox tasks must match one-to-one with unique identifiers');
    }
    return state;
  });
}

export interface DeliveryInspection {
  readonly reservationId: string;
  readonly status: DeliveryTask['status'];
  readonly attempts: number;
  readonly lastError: string | null;
  readonly nextAttemptAt: string | null;
  readonly acknowledgedAt: string | null;
}

// Open one repository per data file in the server process.
export class BookingRepository {
  private readonly mutations = new MutationQueue();

  private constructor(
    private readonly file: string,
    private state: BookingState,
    private readonly generateCode: CodeGenerator,
  ) {}

  static async open(dataDir: string, generateCode = generateConfirmationCode): Promise<BookingRepository> {
    await mkdir(dataDir, { recursive: true });
    const file = join(dataDir, 'bookings.json');
    return new BookingRepository(file, await loadState(file), generateCode);
  }

  async findByCode(code: string): Promise<BookingDetails | undefined> {
    const booking = this.state.bookings.find((entry) => entry.confirmationCode === code);
    return booking && this.detailsFor(booking);
  }

  async findDeliveryByReservationId(reservationId: string): Promise<DeliveryInspection | undefined> {
    const task = this.state.outbox.find((entry) => entry.reservationId === reservationId);
    if (!task) return undefined;
    return {
      reservationId: task.reservationId,
      status: task.status,
      attempts: task.attempts,
      lastError: task.lastError ?? null,
      nextAttemptAt: task.status === 'ACKNOWLEDGED' ? null : task.nextAttemptAt,
      acknowledgedAt: task.acknowledgedAt ?? null,
    };
  }

  countPendingDeliveries(): number {
    let count = 0;
    for (const task of this.state.outbox) {
      if (task.status !== 'ACKNOWLEDGED') count += 1;
    }
    return count;
  }

  findBookingCreatedAt(confirmationCode: string): string | undefined {
    return this.state.bookings.find((entry) => entry.confirmationCode === confirmationCode)?.createdAt;
  }

  create(input: BookingInput): Promise<CreateResult> {
    return this.mutations.run(() => this.createBooking(input));
  }

  reclaimInterrupted(now: string): Promise<void> {
    return this.mutations.run(async () => {
      if (!this.state.outbox.some((task) => task.status === 'IN_FLIGHT')) return;
      const outbox = this.state.outbox.map((task): DeliveryTask => task.status === 'IN_FLIGHT'
        ? { ...task, status: 'PENDING', nextAttemptAt: now }
        : task);
      await this.commit({ ...this.state, outbox });
    });
  }

  claimDue(now: number): Promise<DeliveryTask | undefined> {
    return this.mutations.run(async () => {
      let index = -1;
      let oldest = Infinity;
      for (const [cursor, task] of this.state.outbox.entries()) {
        const due = Date.parse(task.nextAttemptAt);
        if (task.status === 'PENDING' && due <= now && due < oldest) {
          oldest = due;
          index = cursor;
        }
      }
      const task = this.state.outbox[index];
      if (!task) return undefined;

      const claimed: DeliveryTask = { ...task, status: 'IN_FLIGHT', attempts: task.attempts + 1 };
      await this.replaceTask(index, claimed);
      return { ...claimed };
    });
  }

  finishAttempt(claim: DeliveryTask, outcome: DeliveryOutcome): Promise<void> {
    return this.mutations.run(async () => {
      const index = this.state.outbox.findIndex((task) => task.messageId === claim.messageId);
      const current = this.state.outbox[index];
      if (!current || current.status !== 'IN_FLIGHT' || current.attempts !== claim.attempts) {
        throw new Error('Delivery outcome does not match the active claim');
      }

      const next: DeliveryTask = { ...current };
      if (outcome.kind === 'acknowledged') {
        next.status = 'ACKNOWLEDGED';
        next.acknowledgedAt = outcome.at;
        delete next.lastError;
      } else {
        next.status = 'PENDING';
        next.nextAttemptAt = outcome.at;
        next.lastError = outcome.reason;
      }
      await this.replaceTask(index, next);
    });
  }

  private async replaceTask(index: number, task: DeliveryTask): Promise<void> {
    const outbox = [...this.state.outbox];
    outbox[index] = task;
    await this.commit({ ...this.state, outbox });
  }

  private async commit(nextState: BookingState): Promise<void> {
    await commitJson(this.file, nextState);
    this.state = nextState;
  }

  private async createBooking(input: BookingInput): Promise<CreateResult> {
    const existing = this.state.bookings.find((booking) => booking.reservationId === input.reservationId);
    if (existing) {
      return existing.guest === input.guest
        ? { kind: 'existing', details: this.detailsFor(existing) }
        : { kind: 'conflict' };
    }

    const confirmationCode = this.uniqueCode();
    const createdAt = new Date().toISOString();
    const booking: Booking = { ...input, confirmationCode, createdAt };
    const task: DeliveryTask = {
      ...input, confirmationCode, messageId: confirmationCode,
      status: 'PENDING', attempts: 0, nextAttemptAt: createdAt,
    };
    const nextState = {
      bookings: [...this.state.bookings, booking],
      outbox: [...this.state.outbox, task],
    };
    await this.commit(nextState);
    return { kind: 'created', details: { ...booking, deliveryStatus: task.status } };
  }

  private uniqueCode(): string {
    const usedCodes = new Set(this.state.bookings.map((booking) => booking.confirmationCode));
    for (let attempt = 0; attempt < maxCodeAttempts; attempt += 1) {
      const code = confirmationCodeSchema.parse(this.generateCode());
      if (!usedCodes.has(code)) return code;
    }
    throw new Error('Confirmation code allocation exhausted');
  }

  private detailsFor(booking: Booking): BookingDetails {
    const task = this.state.outbox.find((entry) => entry.messageId === booking.confirmationCode);
    if (!task) throw new Error('Booking has no matching delivery task');
    return { ...booking, deliveryStatus: task.status };
  }
}
