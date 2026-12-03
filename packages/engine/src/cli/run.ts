import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { SNAPSHOTS_DIR, ensureHome, resolveHomeDir } from '../home/index.js';
import { startApp, reapStaleRuns, suggestNodeRecipe, validateRecipe } from '../run/index.js';
import type { AppHandle, Recipe } from '../run/index.js';
import { captureSnapshot, cleanupIncompleteExports, disposeSnapshot, exportSnapshot } from '../snapshot/index.js';
import { projectFolderName } from '../watch/index.js';

const USAGE = 'Usage (from packages/engine): pnpm run run <projectRoot> [--recipe <file.json>] [--export <dir>] [--once]';
const SANDBOX_NOTE = 'Note: runs are not sandboxed; only run projects you trust.';

function lastLines(text: string, count: number): string {
  return text.replace(/\n$/, '').split('\n').slice(-count).join('\n');
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      recipe: { type: 'string' },
      export: { type: 'string' },
      once: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [projectArg, ...extra] = positionals;
  if (values.help || projectArg === undefined || extra.length > 0) {
    console.error(USAGE);
    return values.help ? 0 : 2;
  }

  console.log(SANDBOX_NOTE);

  // pnpm runs scripts from the package folder; INIT_CWD is where the user actually typed it.
  const base = process.env.INIT_CWD ?? process.cwd();
  const projectRoot = resolve(base, projectArg);
  const home = ensureHome(resolveHomeDir());

  // Signals during startup abort it; afterwards they stop the running app.
  const abort = new AbortController();
  let handle: AppHandle | undefined;
  let signalled = false;
  const onSignal = (name: string): void => {
    if (signalled) return;
    signalled = true;
    console.log(`${name}: stopping`);
    abort.abort();
    if (handle !== undefined) void handle.stop();
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  const reaped = await reapStaleRuns(home);
  for (const runId of reaped.killed) console.log(`reaped stale run ${runId}`);
  for (const warning of reaped.warnings) console.log(`warning: ${warning}`);

  let recipe: Recipe;
  if (values.recipe !== undefined) {
    recipe = validateRecipe(JSON.parse(readFileSync(resolve(base, values.recipe), 'utf8')));
  } else {
    const suggestion = suggestNodeRecipe(projectRoot);
    for (const reason of suggestion.reasons) console.log(`recipe: ${reason}`);
    if (suggestion.recipe === null) {
      console.error('No recipe could be guessed; pass one with --recipe <file.json>.');
      return 1;
    }
    recipe = suggestion.recipe;
  }
  console.log(`recipe: ${JSON.stringify(recipe)}`);

  let exportDir: string;
  if (values.export !== undefined) {
    exportDir = resolve(base, values.export);
  } else {
    const snapshot = await captureSnapshot(projectRoot, {
      objectRoot: (repoRoot) => join(home, SNAPSHOTS_DIR, projectFolderName(repoRoot)),
      snapshotsRoot: join(home, SNAPSHOTS_DIR),
    });
    try {
      if (realpathSync(snapshot.repoRoot) !== realpathSync(projectRoot)) {
        console.error(`${projectRoot} is inside the repository ${snapshot.repoRoot}; pass the repository root.`);
        return 1;
      }
      for (const warning of snapshot.warnings) console.log(`warning: ${warning}`);
      const projectDir = join(home, SNAPSHOTS_DIR, projectFolderName(snapshot.repoRoot));
      await cleanupIncompleteExports(projectDir);
      exportDir = join(projectDir, snapshot.treeId);
      if (existsSync(exportDir)) {
        console.log(`snapshot ${snapshot.treeId} already exported: ${exportDir}`);
      } else {
        await exportSnapshot(snapshot, exportDir);
        console.log(`exported snapshot ${snapshot.treeId} to ${exportDir}`);
      }
    } finally {
      for (const warning of (await disposeSnapshot(snapshot)).warnings) console.log(`warning: ${warning}`);
    }
  }

  handle = await startApp({ home, exportDir, projectRoot, recipe, signal: abort.signal });
  const { result } = handle;
  console.log(`run id: ${result.runId}`);
  for (const warning of result.warnings) console.log(`warning: ${warning}`);

  if (result.status !== 'ready') {
    if (result.status === 'could-not-verify') {
      console.log(`could not verify: ${result.reason ?? 'the app could not be checked'}`);
    } else {
      console.log(`failed: ${result.status}${result.exitCode !== undefined ? ` (exit code ${result.exitCode}, signal ${result.signal})` : ''}`);
      if (result.reason !== undefined) console.log(`reason: ${result.reason}`);
    }
    console.log(`last 40 log lines:\n${lastLines(result.logTail, 40)}`);
    return signalled ? 0 : 1;
  }
  console.log(`ready at ${result.url} in ${result.startMs} ms`);

  if (values.once === true) {
    const end = await handle.stop();
    console.log(
      `summary: status=ready port=${result.port} run=${result.runId}; ` +
        (end.leftoverPids.length === 0
          ? 'tree kill left nothing behind'
          : `tree kill left processes behind: ${end.leftoverPids.join(', ')}`),
    );
    for (const warning of end.warnings) console.log(`warning: ${warning}`);
    return end.leftoverPids.length === 0 ? 0 : 1;
  }

  console.log('Running. Press Ctrl-C to stop.');
  const end = await handle.ended;
  for (const warning of end.warnings) console.log(`warning: ${warning}`);
  if (end.reason.kind === 'stopped') {
    console.log('stopped; run folder removed');
    return end.leftoverPids.length === 0 ? 0 : 1;
  }
  console.log(`app ended: ${JSON.stringify(end.reason)}`);
  console.log(`last 40 log lines:\n${lastLines(handle.getLog(), 40)}`);
  return 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(`riron run: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  },
);
