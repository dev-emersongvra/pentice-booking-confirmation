import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  bookingSchema, deliveryTaskSchema, type Booking, type BookingDetails, type BookingInput, type DeliveryTask,
} from '../domain/booking.js';
import {
  confirmationCodeSchema, generateConfirmationCode, type CodeGenerator,
} from '../domain/confirmation-code.js';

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

async function loadState(file: string): Promise<BookingState> {
  let contents: string;
  try {
    contents = await readFile(file, 'utf8');
  } catch (error: unknown) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      return { bookings: [], outbox: [] };
    }
    throw new Error(`Unable to read booking persistence file: ${file}`, { cause: error });
  }

  try {
    const state = stateSchema.parse(JSON.parse(contents));
    if (!hasMatchingTasks(state)) {
      throw new Error('Bookings and outbox tasks must match one-to-one with unique identifiers');
    }
    return state;
  } catch (error: unknown) {
    throw new Error(`Invalid booking persistence file: ${file}`, { cause: error });
  }
}

async function commitState(file: string, state: BookingState): Promise<void> {
  const tempFile = `${file}.tmp.${randomUUID()}`;
  const handle = await open(tempFile, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(state), 'utf8');
    } finally {
      await handle.close();
    }
    await rename(tempFile, file);
  } catch (error: unknown) {
    await rm(tempFile, { force: true }).catch(() => undefined);
    throw error;
  }
}

// Open one repository per data file in the server process.
export class BookingRepository {
  private mutationTail = Promise.resolve();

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

  create(input: BookingInput): Promise<CreateResult> {
    const mutation = this.mutationTail.then(() => this.createBooking(input));
    this.mutationTail = mutation.then(() => undefined, () => undefined);
    return mutation;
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
    await commitState(this.file, nextState);
    this.state = nextState;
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
