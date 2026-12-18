import Fastify, {
  LogController,
  type FastifyInstance,
  type FastifyLoggerOptions,
  type FastifyReply,
  type FastifyServerOptions,
} from 'fastify';
import type { LogLevel } from './config.js';
import type { CodeGenerator } from './domain/confirmation-code.js';
import type { DeliveryTransport } from './domain/delivery.js';
import { createAppMetrics, type AppMetrics } from './observability/metrics.js';
import { registerBookingRoutes } from './routes/bookings.js';
import { registerSimulationRoutes, type WorkerHealthState } from './routes/simulation.js';
import { GuestDevice } from './simulator/guest-device.js';
import { SimulatedTransport } from './simulator/transport.js';
import { BookingRepository } from './storage/booking-repository.js';
import { GuestInbox } from './storage/guest-inbox.js';
import { DeliveryWorker, type DeliveryClock } from './worker/delivery-worker.js';

// Supports full 254-char percent-encoded guest IDs and 128-char reservation IDs without truncation.
const maxRouteParamLength = 3_072;

export interface DeliveryOptions {
  readonly clock?: DeliveryClock;
  readonly random?: () => number;
  readonly createTransport?: (simulator: GuestDevice) => DeliveryTransport;
  readonly onSimulatorReady?: (simulator: GuestDevice) => void;
}

export interface BuildAppOptions {
  readonly logger?: boolean | (FastifyLoggerOptions & { level?: LogLevel });
  readonly dataDir?: string;
  readonly generateCode?: CodeGenerator;
  readonly delivery?: DeliveryOptions;
}

export function buildApp(options: BuildAppOptions = {}): FastifyInstance {
  const { dataDir, generateCode, delivery } = options;
  const serverOptions: FastifyServerOptions = {
    logger: options.logger ?? { level: 'info' },
  };

  // Storage is opt-in for the standalone app factory. The executable always passes DATA_DIR.
  if (dataDir === undefined) return Fastify(serverOptions);

  const app = Fastify({
    ...serverOptions,
    routerOptions: {
      maxParamLength: maxRouteParamLength,
    },
    // Request URLs may contain confirmation codes or URL-encoded guest contacts.
    logController: new LogController({ disableRequestLogging: true }),
    frameworkErrors(_error, _request, reply: FastifyReply) {
      void reply.code(400).send({ error: 'Invalid request path' });
    },
  });
  app.register(async (instance) => {
    const stores = await openStores(instance, dataDir, generateCode, delivery);
    const { repository, metrics } = stores;
    let worker: DeliveryWorker | undefined;
    if (stores.device && delivery) {
      const device = stores.device;
      const transport = delivery.createTransport?.(device) ?? new SimulatedTransport(device);
      worker = new DeliveryWorker(repository, transport, instance.log, delivery.clock, delivery.random, metrics);
      instance.addHook('preClose', async () => { await worker?.stop(); });
      instance.addHook('onReady', async () => { worker?.start(); });
      delivery.onSimulatorReady?.(device);
    }
    const getWorkerState = (): WorkerHealthState => {
      if (!worker) return 'disabled';
      return worker.isRunning() ? 'running' : 'stopped';
    };
    registerSimulationRoutes(instance, {
      dataDir,
      repository,
      metrics,
      ...(stores.device && { device: stores.device }),
      getWorkerState,
    });
    registerBookingRoutes(instance, repository, metrics);
  });
  return app;
}

async function openStores(
  app: FastifyInstance, dataDir: string, generateCode: CodeGenerator | undefined, delivery: DeliveryOptions | undefined,
): Promise<{ repository: BookingRepository; metrics: AppMetrics; device?: GuestDevice }> {
  try {
    const repository = await BookingRepository.open(dataDir, generateCode);
    const metrics = createAppMetrics(() => repository.countPendingDeliveries());
    if (!delivery) return { repository, metrics };

    const inbox = await GuestInbox.open(dataDir);
    const now = () => delivery.clock?.now() ?? Date.now();
    await repository.reclaimInterrupted(new Date(now()).toISOString());
    return { repository, metrics, device: new GuestDevice(inbox, app.log, now, metrics) };
  } catch (error: unknown) {
    app.log.error({ event: 'storage_error', operation: 'open_delivery_stores' }, 'Persistence initialization failed');
    throw error;
  }
}
