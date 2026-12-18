import { buildApp } from './app.js';
import { parseConfig } from './config.js';

async function main(): Promise<void> {
  const config = parseConfig(process.env);
  const app = buildApp({
    dataDir: config.dataDir,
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
    } catch (error: unknown) {
      app.log.error(
        { event: 'server_shutdown_error', err: error },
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

  await app.listen({ host: config.host, port: config.port });
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Fatal startup error: ${message}\n`);
  process.exitCode = 1;
});
