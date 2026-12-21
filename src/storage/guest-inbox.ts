import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { guestParamSchema } from '../domain/booking.js';
import { deliveryContactSchema, deliveryMessageSchema, type DeliveryContact, type DeliveryMessage } from '../domain/delivery.js';
import { commitJson, loadJson, MutationQueue } from './json-file.js';

const inboxEntrySchema = deliveryMessageSchema.extend({
  receivedAt: z.iso.datetime(),
  deliveredTo: deliveryContactSchema.optional(),
});
const contactEntrySchema = z.strictObject({
  guest: z.string().refine((guest) => guestParamSchema.safeParse(guest).success && guest === guest.trim()),
  revision: z.int().positive(),
  contact: deliveryContactSchema,
});
const inboxSchema = z.strictObject({
  messages: z.array(inboxEntrySchema),
  contacts: z.array(contactEntrySchema).optional(),
}).refine(({ messages, contacts = [] }) =>
  messages.every((entry) => entry.messageId === entry.confirmationCode)
  && new Set(messages.map((entry) => entry.messageId)).size === messages.length
  && new Set(contacts.map((entry) => entry.guest)).size === contacts.length);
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

  contactRevision(guest: string): number {
    return this.contactFor(guest)?.revision ?? 0;
  }

  setContact(guest: string, contact: DeliveryContact): Promise<void> {
    return this.mutations.run(async () => {
      const previous = this.contactFor(guest);
      if (previous?.contact.channel === contact.channel && previous.contact.address === contact.address) return;

      const entry = contactEntrySchema.parse({ guest, contact, revision: (previous?.revision ?? 0) + 1 });
      const contacts = (this.state.contacts ?? []).filter((record) => record.guest !== guest);
      await this.commit({ ...this.state, contacts: [...contacts, entry] });
    });
  }

  accept(
    message: DeliveryMessage, receivedAt: string, expectedRevision: number,
  ): Promise<'accepted' | 'duplicate' | 'conflict' | 'stale_contact'> {
    return this.mutations.run(async () => {
      if (message.messageId !== message.confirmationCode) return 'conflict';
      const existing = this.state.messages.find((entry) => entry.messageId === message.messageId);
      if (existing) {
        return existing.reservationId === message.reservationId && existing.guest === message.guest
          && existing.confirmationCode === message.confirmationCode ? 'duplicate' : 'conflict';
      }

      // A committed receipt can replay its ACK across contact changes. Only first acceptance is fenced.
      const destination = this.contactFor(message.guest);
      if ((destination?.revision ?? 0) !== expectedRevision) return 'stale_contact';

      const entry = inboxEntrySchema.parse({
        ...message, receivedAt, ...(destination && { deliveredTo: destination.contact }),
      });
      await this.commit({ ...this.state, messages: [...this.state.messages, entry] });
      return 'accepted';
    });
  }

  async read(guest: string): Promise<InboxEntry[]> {
    return this.state.messages.filter((entry) => entry.guest === guest).map((entry) => structuredClone(entry));
  }

  private contactFor(guest: string) {
    return this.state.contacts?.find((entry) => entry.guest === guest);
  }

  private async commit(nextState: InboxState): Promise<void> {
    await commitJson(this.file, nextState);
    this.state = nextState;
  }
}
