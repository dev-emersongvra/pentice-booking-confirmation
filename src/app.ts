import Fastify, {
  type FastifyInstance,
  type FastifyLoggerOptions,
  type FastifyServerOptions,
} from 'fastify';
import type { LogLevel } from './config.js';

export interface BuildAppOptions {
  readonly logger?: boolean | (FastifyLoggerOptions & { level?: LogLevel });
}

export function buildApp(options: BuildAppOptions = {}): FastifyInstance {
  const serverOptions: FastifyServerOptions = {
    logger: options.logger ?? { level: 'info' },
  };

  return Fastify(serverOptions);
}
