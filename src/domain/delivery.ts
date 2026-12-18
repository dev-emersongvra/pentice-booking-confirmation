import { z } from 'zod';
import { bookingSchema } from './booking.js';
import { confirmationCodeSchema } from './confirmation-code.js';

export const deliveryMessageSchema = bookingSchema.pick({
  reservationId: true, guest: true, confirmationCode: true,
}).extend({ messageId: confirmationCodeSchema });

export type DeliveryMessage = z.infer<typeof deliveryMessageSchema>;
export interface DeliveryAck { readonly messageId: string }

export type DeliveryFailureReason =
  | 'offline' | 'ack_lost' | 'message_conflict' | 'inbox_storage'
  | 'transport_error' | 'ack_mismatch' | 'timeout';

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
