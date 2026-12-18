import { z } from 'zod';

const logLevelSchema = z.enum([
  'fatal',
  'error',
  'warn',
  'info',
  'debug',
  'trace',
  'silent',
]);

export type LogLevel = z.infer<typeof logLevelSchema>;

export interface AppConfig {
  readonly host: string;
  readonly port: number;
  readonly dataDir: string;
  readonly logLevel: LogLevel;
}

const rawEnvSchema = z.object({
  HOST: z.string().trim().min(1, 'HOST must not be empty').optional(),
  PORT: z
    .string()
    .trim()
    .regex(/^\d+$/, 'PORT must be an integer string')
    .transform((value) => Number(value))
    .refine((port) => Number.isInteger(port) && port >= 0 && port <= 65535, {
      message: 'PORT must be between 0 and 65535',
    })
    .optional(),
  DATA_DIR: z.string().trim().min(1, 'DATA_DIR must not be empty').optional(),
  LOG_LEVEL: logLevelSchema.optional(),
});

export function parseConfig(
  env: Record<string, string | undefined> = process.env,
): AppConfig {
  const parsed = rawEnvSchema.parse({
    HOST: env['HOST'],
    PORT: env['PORT'],
    DATA_DIR: env['DATA_DIR'],
    LOG_LEVEL: env['LOG_LEVEL'],
  });

  return {
    host: parsed.HOST ?? '127.0.0.1',
    port: parsed.PORT ?? 3000,
    dataDir: parsed.DATA_DIR ?? './data',
    logLevel: parsed.LOG_LEVEL ?? 'info',
  };
}
