import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { DeliveryFailure, type DeliveryAck, type DeliveryMessage, type DeliveryTransport } from '../domain/delivery.js';
import type { GuestDevice } from './guest-device.js';

export class SimulatedTransport implements DeliveryTransport {
  private readonly active = new Map<string, Promise<DeliveryAck>>();

  constructor(
    private readonly device: GuestDevice,
    private readonly beforeAdmission: (signal: AbortSignal) => Promise<void> =
      (signal) => yieldToEventLoop(undefined, { signal }),
  ) {}

  async send(message: DeliveryMessage, signal: AbortSignal): Promise<DeliveryAck> {
    // A timed-out admission can still be finishing its inbox write.
    if (this.active.has(message.messageId)) throw new DeliveryFailure('transport_error');
    const operation = this.deliver(message, signal);
    this.active.set(message.messageId, operation);
    try {
      return await operation;
    } finally {
      this.active.delete(message.messageId);
    }
  }

  async close(): Promise<void> {
    await Promise.allSettled(this.active.values());
  }

  private async deliver(message: DeliveryMessage, signal: AbortSignal): Promise<DeliveryAck> {
    // Yield asynchronously before admission. An admitted durable write may finish after abort.
    const revision = this.device.contactRevision(message.guest);
    await this.beforeAdmission(signal);
    signal.throwIfAborted();
    return this.device.receive(message, revision);
  }
}
