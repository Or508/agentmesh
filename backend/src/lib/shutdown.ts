import { logger } from './logger.js';

const FORCE_EXIT_AFTER_MS = 15_000;

export function onShutdown(cleanup: () => Promise<void>): void {
  let shuttingDown = false;

  const handler = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down');

    const forceExit = setTimeout(() => {
      logger.error('Graceful shutdown timed out, forcing exit');
      process.exit(1);
    }, FORCE_EXIT_AFTER_MS);
    forceExit.unref();

    cleanup()
      .then(() => process.exit(0))
      .catch((err: unknown) => {
        logger.error({ err }, 'Error during shutdown');
        process.exit(1);
      });
  };

  process.once('SIGINT', handler);
  process.once('SIGTERM', handler);
}
