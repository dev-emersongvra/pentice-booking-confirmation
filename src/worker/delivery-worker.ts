import type { FastifyBaseLogger } from 'fastify';
import type { DeliveryTask } from '../domain/booking.js';
import {
  DeliveryFailure, type DeliveryFailureReason, type DeliveryOutcome, type DeliveryTransport,
} from '../domain/delivery.js';
import type { AppMetrics } from '../observability/metrics.js';
import type { BookingRepository } from '../storage/booking-repository.js';

export interface DeliveryClock {
  now(): number;
  schedule(callback: () => void, delay: number): () => void;
}

const systemClock: DeliveryClock = {
  now: Date.now,
  schedule(callback, delay) {
    const timer = setTimeout(callback, delay);
    return () => clearTimeout(timer);
  },
};

const pollInterval = 100;
const storageRetryInterval = 250;
const attemptTimeout = 1_000;
const initialBackoff = 250;
const maxBackoff = 5_000;
const maxExponent = Math.ceil(Math.log2(maxBackoff / initialBackoff));

type AttemptResult = { kind: 'acknowledged' | 'interrupted' } | { kind: 'failure'; reason: DeliveryFailureReason };

export class DeliveryWorker {
  private running = false;
  private cancelTick: (() => void) | undefined;
  private inProgress: Promise<void> | undefined;
  private stopping: Promise<void> | undefined;
  private activeAttempt: AbortController | undefined;
  private pendingOutcome: { task: DeliveryTask; outcome: DeliveryOutcome } | undefined;

  constructor(
    private readonly repository: BookingRepository,
    private readonly transport: DeliveryTransport,
    private readonly logger: Pick<FastifyBaseLogger, 'info' | 'error'>,
    private readonly clock: DeliveryClock = systemClock,
    private readonly random: () => number = Math.random,
    private readonly metrics?: Pick<
      AppMetrics,
      'recordDeliveryAttempt' | 'recordDeliveryRetry' | 'recordConfirmationAcknowledged'
    >,
  ) {}

  isRunning(): boolean {
    return this.running;
  }

  start(): void {
    if (this.running || this.stopping) return;
    this.running = true;
    this.schedule(0);
  }

  stop(): Promise<void> {
    this.stopping ??= this.stopWorker();
    return this.stopping;
  }

  private async stopWorker(): Promise<void> {
    this.running = false;
    this.cancelTick?.();
    this.activeAttempt?.abort();
    await this.inProgress;
    await this.transport.close?.();
  }

  private schedule(delay: number): void {
    this.cancelTick = this.clock.schedule(() => {
      this.cancelTick = undefined;
      if (!this.running) return;
      this.inProgress = this.tick().then((nextDelay) => {
        this.inProgress = undefined;
        if (this.running) this.schedule(nextDelay);
      });
    }, delay);
  }

  private async tick(): Promise<number> {
    try {
      return await this.processOne();
    } catch {
      const operation = this.pendingOutcome ? 'commit_delivery_outcome' : 'claim_delivery_task';
      this.logger.error({ event: 'storage_error', operation }, 'Delivery storage operation failed');
      return storageRetryInterval;
    }
  }

  private async processOne(): Promise<number> {
    if (!this.pendingOutcome) {
      const task = await this.repository.claimDue(this.clock.now());
      if (!task || !this.running) return pollInterval;

      this.logger.info({ event: 'delivery_attempt', attempts: task.attempts }, 'Attempting confirmation delivery');
      this.metrics?.recordDeliveryAttempt();
      const result = await this.send(task);
      if (result.kind === 'interrupted') return pollInterval;

      const now = this.clock.now();
      const outcome: DeliveryOutcome = result.kind === 'failure'
        ? { kind: 'retry', reason: result.reason, at: new Date(now + this.retryDelay(task.attempts)).toISOString() }
        : { kind: 'acknowledged', at: new Date(now).toISOString() };
      this.pendingOutcome = { task, outcome };
    }

    // Hold the outcome until its write succeeds. A failed ACK write alone never resends the message.
    const { task, outcome } = this.pendingOutcome;
    await this.repository.finishAttempt(task, outcome);
    this.pendingOutcome = undefined;
    if (outcome.kind === 'acknowledged') {
      this.logger.info({ event: 'confirmation_acknowledged', attempts: task.attempts }, 'Confirmation acknowledged');
      const createdAt = this.repository.findBookingCreatedAt(task.messageId);
      const durationSeconds = createdAt !== undefined
        ? Math.max(0, (Date.parse(outcome.at) - Date.parse(createdAt)) / 1_000)
        : 0;
      this.metrics?.recordConfirmationAcknowledged(durationSeconds);
    } else {
      this.logger.info({
        event: 'delivery_retry_scheduled', attempts: task.attempts, reason: outcome.reason, nextAttemptAt: outcome.at,
      }, 'Confirmation will be retried');
      this.metrics?.recordDeliveryRetry();
    }
    return 0;
  }

  private retryDelay(attempts: number): number {
    const ceiling = Math.min(maxBackoff, initialBackoff * 2 ** Math.min(attempts - 1, maxExponent));
    return Math.floor(ceiling * (0.8 + this.random() * 0.2));
  }

  private async send(task: DeliveryTask): Promise<AttemptResult> {
    const controller = new AbortController();
    this.activeAttempt = controller;
    const { signal } = controller;
    let cleanup = () => {};
    const deadline = new Promise<AttemptResult>((resolve) => {
      const onAbort = () => resolve({ kind: 'interrupted' });
      signal.addEventListener('abort', onAbort, { once: true });
      const cancelDeadline = this.clock.schedule(() => {
        resolve({ kind: 'failure', reason: 'timeout' });
        controller.abort();
      }, attemptTimeout);
      cleanup = () => {
        cancelDeadline();
        signal.removeEventListener('abort', onAbort);
      };
    });

    const { messageId, confirmationCode, reservationId, guest } = task;
    const delivery = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return this.transport.send({ messageId, confirmationCode, reservationId, guest }, signal);
    }).then<AttemptResult, AttemptResult>(
      (ack) => ack?.messageId === messageId
        ? { kind: 'acknowledged' }
        : { kind: 'failure', reason: 'ack_mismatch' },
      (error: unknown) => ({
        kind: 'failure', reason: error instanceof DeliveryFailure ? error.reason : 'transport_error',
      }),
    );

    try {
      return await Promise.race([delivery, deadline]);
    } finally {
      cleanup();
      this.activeAttempt = undefined;
    }
  }
}
