import { constants } from 'node:fs';
import { access, lstat, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { guestParamSchema, reservationIdParamSchema } from '../domain/booking.js';
import { deliveryContactSchema } from '../domain/delivery.js';
import type { AppMetrics } from '../observability/metrics.js';
import type { GuestDevice } from '../simulator/guest-device.js';
import type { BookingRepository } from '../storage/booking-repository.js';

const guestModeBodySchema = z.strictObject({
  mode: z.enum(['ONLINE', 'OFFLINE', 'DROP_NEXT_ACK']),
});

export type WorkerHealthState = 'running' | 'stopped' | 'disabled';

export interface ObservabilityRouteContext {
  readonly dataDir: string;
  readonly repository: BookingRepository;
  readonly metrics: AppMetrics;
  readonly device?: GuestDevice;
  readonly getWorkerState: () => WorkerHealthState;
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

async function verifyPersistenceEntry(filePath: string): Promise<boolean> {
  try {
    const entry = await lstat(filePath);
    if (!entry.isFile()) return false;
    await access(filePath, constants.R_OK | constants.W_OK);
    return true;
  } catch (error: unknown) {
    // An absent file before its first commit is healthy; symlinks (including dangling ones) fail entry.isFile().
    return isNotFound(error);
  }
}

async function verifyStorageReady(dataDir: string, checkInboxFile: boolean): Promise<boolean> {
  try {
    const dirEntry = await stat(dataDir);
    if (!dirEntry.isDirectory()) return false;
    await access(dataDir, constants.R_OK | constants.W_OK);

    const bookingsReady = await verifyPersistenceEntry(join(dataDir, 'bookings.json'));
    if (!bookingsReady) return false;

    if (checkInboxFile) {
      const inboxReady = await verifyPersistenceEntry(join(dataDir, 'guest-inbox.json'));
      if (!inboxReady) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function registerSimulationRoutes(app: FastifyInstance, context: ObservabilityRouteContext): void {
  const { dataDir, repository, metrics, device, getWorkerState } = context;

  app.get('/health', async (_request, reply) => {
    const storageOk = await verifyStorageReady(dataDir, device !== undefined);
    const payload = {
      status: storageOk ? 'ok' : 'unhealthy',
      checks: {
        storage: storageOk ? 'ok' : 'error',
      },
      deliveryWorker: getWorkerState(),
      pendingDeliveries: repository.countPendingDeliveries(),
    } as const;

    return reply.code(storageOk ? 200 : 503).send(payload);
  });

  app.get('/metrics', async (_request, reply) => {
    const body = await metrics.render();
    return reply.header('content-type', metrics.contentType).code(200).send(body);
  });

  app.get<{ Params: { reservationId: string } }>('/bookings/:reservationId/delivery', async (request, reply) => {
    const parsedId = reservationIdParamSchema.safeParse(request.params.reservationId);
    if (!parsedId.success) {
      return reply.code(400).send({ error: 'Invalid reservation identifier' });
    }

    const inspection = await repository.findDeliveryByReservationId(parsedId.data);
    if (!inspection) {
      return reply.code(404).send({ error: 'Reservation not found' });
    }
    return reply.code(200).send(inspection);
  });

  if (!device) return;

  app.put<{ Params: { guest: string } }>('/sim/guests/:guest/contact', {
    errorHandler(error, request, reply) {
      if (error.statusCode && error.statusCode >= 400 && error.statusCode < 500) {
        return reply.code(400).send({ error: 'Invalid contact payload' });
      }
      request.log.error({ event: 'storage_error', operation: 'update_guest_contact' }, 'Contact update failed');
      return reply.code(503).send({ error: 'Contact unavailable' });
    },
  }, async (request, reply) => {
    const guest = guestParamSchema.safeParse(request.params.guest);
    const contact = z.strictObject({ channel: z.string(), address: z.string().trim() })
      .pipe(deliveryContactSchema).safeParse(request.body);
    if (!guest.success || !contact.success) {
      return reply.code(400).send({ error: 'Invalid guest or contact payload' });
    }

    await device.setContact(guest.data, contact.data);
    return reply.code(204).send();
  });

  app.post<{ Params: { guest: string } }>('/sim/guests/:guest/mode', {
    errorHandler(error, request, reply) {
      if (error.statusCode && error.statusCode >= 400 && error.statusCode < 500) {
        return reply.code(400).send({ error: 'Invalid simulation mode payload' });
      }
      request.log.error({ event: 'simulation_request_error' }, 'Simulation mode update failed');
      return reply.code(500).send({ error: 'Simulation unavailable' });
    },
  }, async (request, reply) => {
    const parsedGuest = guestParamSchema.safeParse(request.params.guest);
    if (!parsedGuest.success) {
      return reply.code(400).send({ error: 'Invalid guest identifier' });
    }

    const parsedBody = guestModeBodySchema.safeParse(request.body);
    if (!parsedBody.success) {
      return reply.code(400).send({ error: 'Invalid simulation mode payload' });
    }

    device.setMode(parsedGuest.data, parsedBody.data.mode);
    return reply.code(200).send({
      guest: parsedGuest.data,
      mode: parsedBody.data.mode,
    });
  });

  app.get<{ Params: { guest: string } }>('/sim/guests/:guest/inbox', async (request, reply) => {
    const parsedGuest = guestParamSchema.safeParse(request.params.guest);
    if (!parsedGuest.success) {
      return reply.code(400).send({ error: 'Invalid guest identifier' });
    }

    const messages = await device.readInbox(parsedGuest.data);
    return reply.code(200).send({
      guest: parsedGuest.data,
      messages,
    });
  });
}
