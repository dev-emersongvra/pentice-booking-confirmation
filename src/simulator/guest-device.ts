import type { FastifyBaseLogger } from 'fastify';
import { DeliveryFailure, type DeliveryAck, type DeliveryContact, type DeliveryMessage } from '../domain/delivery.js';
import type { AppMetrics } from '../observability/metrics.js';
import type { GuestInbox } from '../storage/guest-inbox.js';

export type GuestMode = 'ONLINE' | 'OFFLINE' | 'DROP_NEXT_ACK';

export class GuestDevice {
  private readonly modes = new Map<string, { mode: Exclude<GuestMode, 'ONLINE'> }>();

  constructor(
    private readonly inbox: GuestInbox,
    private readonly logger: Pick<FastifyBaseLogger, 'info' | 'error'>,
    private readonly now: () => number = Date.now,
    private readonly metrics?: Pick<AppMetrics, 'recordDuplicatePrevented'>,
  ) {}

  setMode(guest: string, mode: GuestMode): void {
    if (mode === 'ONLINE') this.modes.delete(guest);
    else this.modes.set(guest, { mode });
  }

  readInbox(guest: string) {
    return this.inbox.read(guest);
  }

  setContact(guest: string, contact: DeliveryContact): Promise<void> {
    return this.inbox.setContact(guest, contact);
  }

  contactRevision(guest: string): number {
    return this.inbox.contactRevision(guest);
  }

  async receive(message: DeliveryMessage, expectedRevision = this.contactRevision(message.guest)): Promise<DeliveryAck> {
    const setting = this.modes.get(message.guest);
    if (setting?.mode === 'OFFLINE') throw new DeliveryFailure('offline');

    let result: Awaited<ReturnType<GuestInbox['accept']>>;
    try {
      result = await this.inbox.accept(message, new Date(this.now()).toISOString(), expectedRevision);
    } catch {
      this.logger.error({ event: 'storage_error', operation: 'accept_inbox_message' }, 'Inbox write failed');
      throw new DeliveryFailure('inbox_storage');
    }
    if (result === 'stale_contact') throw new DeliveryFailure(result);
    if (result === 'conflict') throw new DeliveryFailure('message_conflict');
    if (result === 'duplicate') {
      this.logger.info({ event: 'duplicate_suppressed' }, 'Duplicate confirmation suppressed');
      this.metrics?.recordDuplicatePrevented();
    }

    // Consume this setting once, even if two receives were waiting on the inbox queue.
    if (setting?.mode === 'DROP_NEXT_ACK' && this.modes.get(message.guest) === setting) {
      this.modes.delete(message.guest);
      throw new DeliveryFailure('ack_lost');
    }
    return { messageId: message.messageId };
  }
}
