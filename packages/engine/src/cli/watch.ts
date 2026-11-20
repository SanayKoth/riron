import { parseArgs } from 'node:util';
import { DEFAULT_QUIET_MS } from '../settle/index.js';
import { startWatch } from '../watch/index.js';

const USAGE = 'Usage: pnpm --filter @riron/engine watch [--quiet-ms N]';

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { 'quiet-ms': { type: 'string' }, help: { type: 'boolean', short: 'h' } },
  });
  if (values.help) {
    console.error(USAGE);
    return;
  }
  let quietMs = DEFAULT_QUIET_MS;
  if (values['quiet-ms'] !== undefined) {
    quietMs = Number(values['quiet-ms']);
    if (!Number.isInteger(quietMs) || quietMs < 0) {
      console.error(`--quiet-ms must be a non-negative integer.\n${USAGE}`);
      process.exitCode = 2;
      return;
    }
  }

  const engine = await startWatch({ quietMs });
  console.log(`riron watch: listening on 127.0.0.1:${engine.port}, home ${engine.home}, quiet window ${quietMs} ms`);

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) process.exit(0); // second signal: stop waiting
    shuttingDown = true;
    console.log(`riron watch: ${signal}, shutting down`);
    engine.close().then(
      () => process.exit(0),
      (error: unknown) => {
        console.error(`riron watch: error during shutdown: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(0);
      },
    );
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error: unknown) => {
  console.error(`riron watch: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
