import Fastify, {
  LogController,
  type FastifyInstance,
  type FastifyLoggerOptions,
  type FastifyReply,
  type FastifyServerOptions,
} from 'fastify';
import type { LogLevel } from './config.js';
import type { CodeGenerator } from './domain/confirmation-code.js';
import { registerBookingRoutes } from './routes/bookings.js';
import { BookingRepository } from './storage/booking-repository.js';

export interface BuildAppOptions {
  readonly logger?: boolean | (FastifyLoggerOptions & { level?: LogLevel });
  readonly dataDir?: string;
  readonly generateCode?: CodeGenerator;
}

export function buildApp(options: BuildAppOptions = {}): FastifyInstance {
  const { dataDir, generateCode } = options;
  const serverOptions: FastifyServerOptions = {
    logger: options.logger ?? { level: 'info' },
  };

  // Storage is opt-in for the standalone app factory. The executable always passes DATA_DIR.
  if (dataDir === undefined) return Fastify(serverOptions);

  const app = Fastify({
    ...serverOptions,
    // Request URLs may contain confirmation codes.
    logController: new LogController({ disableRequestLogging: true }),
    frameworkErrors(_error, _request, reply: FastifyReply) {
      void reply.code(400).send({ error: 'Invalid request path' });
    },
  });
  app.register(async (instance) => {
    const repository = await BookingRepository.open(dataDir, generateCode);
    registerBookingRoutes(instance, repository);
  });
  return app;
}
