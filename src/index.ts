import { buildApp } from './app.js';
import { parseConfig } from './config.js';

async function main(): Promise<void> {
  const config = parseConfig(process.env);
  const app = buildApp({
    dataDir: config.dataDir,
    delivery: {},
    logger: config.logLevel === 'silent' ? false : { level: config.logLevel },
  });

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    app.log.info(
      { event: 'server_shutting_down', signal },
      'Graceful shutdown initiated',
    );
    try {
      await app.close();
      process.exitCode = 0;
    } catch {
      app.log.error(
        { event: 'server_shutdown_error' },
        'Error during graceful shutdown',
      );
      process.exitCode = 1;
    }
  };

  process.once('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  try {
    await app.listen({ host: config.host, port: config.port });
  } catch (error: unknown) {
    await app.close().catch(() => {
      app.log.error({ event: 'server_shutdown_error' }, 'Error closing server after startup failure');
    });
    throw error;
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Fatal startup error: ${message}\n`);
  process.exitCode = 1;
});
