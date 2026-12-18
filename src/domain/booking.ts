import { z } from 'zod';
import { confirmationCodeSchema } from './confirmation-code.js';

const reservationId = z.string().min(1).max(128);
const guest = z.string().min(1).max(254);
const normalized = (value: string) => value === value.trim();
const bookingInputFields = {
  reservationId: reservationId.refine(normalized),
  guest: guest.refine(normalized),
};

export const bookingInputSchema = z.strictObject({
  reservationId: z.string().trim().pipe(reservationId),
  guest: z.string().trim().pipe(guest),
});

export const bookingSchema = z.strictObject({
  ...bookingInputFields,
  confirmationCode: confirmationCodeSchema,
  createdAt: z.iso.datetime(),
});

export const deliveryTaskSchema = z.strictObject({
  ...bookingInputFields,
  messageId: confirmationCodeSchema,
  confirmationCode: confirmationCodeSchema,
  status: z.enum(['PENDING', 'IN_FLIGHT', 'ACKNOWLEDGED']),
  attempts: z.int().nonnegative(),
  nextAttemptAt: z.iso.datetime(),
  lastError: z.string().optional(),
  acknowledgedAt: z.iso.datetime().optional(),
});

export type BookingInput = z.infer<typeof bookingInputSchema>;
export type Booking = z.infer<typeof bookingSchema>;
export type DeliveryTask = z.infer<typeof deliveryTaskSchema>;
export type BookingDetails = Booking & { deliveryStatus: DeliveryTask['status'] };
