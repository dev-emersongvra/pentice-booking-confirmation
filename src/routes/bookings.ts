import type { FastifyInstance } from 'fastify';
import { bookingInputSchema } from '../domain/booking.js';
import { lookupCodeSchema } from '../domain/confirmation-code.js';
import type { AppMetrics } from '../observability/metrics.js';
import type { BookingRepository } from '../storage/booking-repository.js';

export function registerBookingRoutes(
  app: FastifyInstance,
  repository: BookingRepository,
  metrics?: Pick<AppMetrics, 'recordBookingCreated'>,
): void {
  app.post('/bookings', {
    errorHandler(error, request, reply) {
      if (error.statusCode && error.statusCode >= 400 && error.statusCode < 500) {
        return reply.code(400).send({ error: 'Invalid booking payload' });
      }
      request.log.error({ event: 'booking_request_error' }, 'Booking request failed');
      return reply.code(500).send({ error: 'Booking unavailable' });
    },
  }, async (request, reply) => {
    const input = bookingInputSchema.safeParse(request.body);
    if (!input.success) {
      return reply.code(400).send({ error: 'Invalid booking payload' });
    }

    try {
      const result = await repository.create(input.data);
      if (result.kind === 'conflict') {
        return reply.code(409).send({ error: 'Reservation already exists for another guest' });
      }
      const { reservationId, deliveryStatus, createdAt } = result.details;
      if (result.kind === 'created') {
        request.log.info({ event: 'booking_created' }, 'Booking persisted');
        metrics?.recordBookingCreated();
      }
      return reply.code(result.kind === 'created' ? 202 : 200).send({ reservationId, deliveryStatus, createdAt });
    } catch {
      request.log.error({ event: 'storage_error', operation: 'create_booking' }, 'Booking creation failed');
      return reply.code(503).send({ error: 'Booking unavailable' });
    }
  });

  app.get<{ Params: { code: string } }>('/:code', async (request, reply) => {
    const code = lookupCodeSchema.safeParse(request.params.code);
    if (!code.success) {
      return reply.code(400).send({ error: 'Invalid confirmation code' });
    }
    const booking = await repository.findByCode(code.data);
    return booking ?? reply.code(404).send({ error: 'Booking not found' });
  });
}
