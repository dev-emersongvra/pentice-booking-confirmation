import { z } from 'zod';
import { bookingSchema } from './booking.js';
import { confirmationCodeSchema } from './confirmation-code.js';

export const deliveryMessageSchema = bookingSchema.pick({
  reservationId: true, guest: true, confirmationCode: true,
}).extend({ messageId: confirmationCodeSchema });

export const deliveryContactSchema = z.discriminatedUnion('channel', [
  z.strictObject({ channel: z.literal('EMAIL'), address: z.email().max(254) }),
  z.strictObject({ channel: z.literal('SMS'), address: z.string().regex(/^\+[1-9][0-9]{1,14}$/) }),
]);

export type DeliveryContact = z.infer<typeof deliveryContactSchema>;
export type DeliveryMessage = z.infer<typeof deliveryMessageSchema>;
export interface DeliveryAck { readonly messageId: string }

export type DeliveryFailureReason =
  | 'offline' | 'ack_lost' | 'message_conflict' | 'inbox_storage'
  | 'transport_error' | 'ack_mismatch' | 'timeout' | 'stale_contact';

export class DeliveryFailure extends Error {
  constructor(readonly reason: DeliveryFailureReason) {
    super(reason);
  }
}

export type DeliveryOutcome =
  | { kind: 'acknowledged'; at: string }
  | { kind: 'retry'; reason: DeliveryFailureReason; at: string };

export interface DeliveryTransport {
  send(message: DeliveryMessage, signal: AbortSignal): Promise<DeliveryAck>;
  close?(): Promise<void>;
}
