import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { captureSnapshot, exportSnapshot } from '../snapshot/index.js';

const USAGE = 'Usage: pnpm --filter @riron/engine snapshot <repoPath> [--export <destDir>]';

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { export: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
  });
  const [repoPath, ...extra] = positionals;
  if (values.help || repoPath === undefined || extra.length > 0) {
    console.error(USAGE);
    process.exitCode = values.help ? 0 : 2;
    return;
  }

  // pnpm runs scripts from the package folder; INIT_CWD is where the user actually typed it.
  const base = process.env.INIT_CWD ?? process.cwd();
  const snapshot = await captureSnapshot(resolve(base, repoPath));
  const output: { snapshot: typeof snapshot; export?: Awaited<ReturnType<typeof exportSnapshot>> } = {
    snapshot,
  };
  if (values.export !== undefined) {
    output.export = await exportSnapshot(snapshot, resolve(base, values.export));
  }
  console.log(JSON.stringify(output, null, 2));
}

main().catch((error: unknown) => {
  console.error(`riron snapshot: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
