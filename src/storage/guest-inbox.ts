import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { deliveryMessageSchema, type DeliveryMessage } from '../domain/delivery.js';
import { commitJson, loadJson, MutationQueue } from './json-file.js';

const inboxEntrySchema = deliveryMessageSchema.extend({ receivedAt: z.iso.datetime() });
const inboxSchema = z.strictObject({ messages: z.array(inboxEntrySchema) }).refine(({ messages }) =>
  messages.every((entry) => entry.messageId === entry.confirmationCode)
  && new Set(messages.map((entry) => entry.messageId)).size === messages.length);

type InboxEntry = z.infer<typeof inboxEntrySchema>;
type InboxState = z.infer<typeof inboxSchema>;

export class GuestInbox {
  private readonly mutations = new MutationQueue();

  private constructor(private readonly file: string, private state: InboxState) {}

  static async open(dataDir: string): Promise<GuestInbox> {
    await mkdir(dataDir, { recursive: true });
    const file = join(dataDir, 'guest-inbox.json');
    const state = await loadJson(file, 'guest inbox', { messages: [] }, (value) => inboxSchema.parse(value));
    return new GuestInbox(file, state);
  }

  accept(message: DeliveryMessage, receivedAt: string): Promise<'accepted' | 'duplicate' | 'conflict'> {
    return this.mutations.run(async () => {
      if (message.messageId !== message.confirmationCode) return 'conflict';
      const existing = this.state.messages.find((entry) => entry.messageId === message.messageId);
      if (existing) {
        return existing.reservationId === message.reservationId && existing.guest === message.guest
          && existing.confirmationCode === message.confirmationCode ? 'duplicate' : 'conflict';
      }

      const entry = inboxEntrySchema.parse({ ...message, receivedAt });
      const nextState = { messages: [...this.state.messages, entry] };
      await commitJson(this.file, nextState);
      this.state = nextState;
      return 'accepted';
    });
  }

  async read(guest: string): Promise<InboxEntry[]> {
    return this.state.messages.filter((entry) => entry.guest === guest).map((entry) => ({ ...entry }));
  }
}
