import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { DepsInstallError } from '../eval/deps.js';
import { loadCorpus } from '../eval/corpus.js';
import { PinError, applyEvalRetention, describeEvalRetention, setPinned } from '../eval/retention.js';
import { SelectionError, runCorpus } from '../eval/runner.js';
import { formatSummary, score } from '../eval/score.js';
import type { RunResults } from '../eval/types.js';
import { ensureHome, resolveHomeDir } from '../home/index.js';

const USAGE = [
  'Usage (from packages/engine):',
  '  pnpm run eval [--app <name>] [--case <id>] [--repeat N] [--no-checks] [--json]',
  '  pnpm run eval:score <results.json> [--json]',
  '  pnpm run eval:pin <result-folder-name> [--remove]',
].join('\n');
const SANDBOX_NOTE = 'Note: runs are not sandboxed; only run projects you trust.';
const MAX_REPEAT = 20;

class UsageError extends Error {}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

function scoreCommand(file: string | undefined, json: boolean, base: string): number {
  if (file === undefined) throw new UsageError('eval:score needs the path of a results.json');
  let results: RunResults;
  try {
    results = JSON.parse(readFileSync(resolve(base, file), 'utf8')) as RunResults;
  } catch (error) {
    throw new UsageError(`could not read ${file}: ${(error as Error).message}`);
  }
  if (typeof results !== 'object' || results === null || !Array.isArray(results.runs) || typeof results.corpusVersion !== 'string') {
    throw new UsageError(`${file} is not a results.json written by pnpm run eval`);
  }
  const scored = score(results, loadCorpus());
  console.log(json ? JSON.stringify(scored, null, 2) : formatSummary(scored));
  return 0;
}

async function pinCommand(name: string | undefined, remove: boolean): Promise<number> {
  if (name === undefined) throw new UsageError('eval:pin needs the name of a result folder, for example 20261203T031327Z-93f08f5e');
  const home = ensureHome(resolveHomeDir());
  try {
    const changed = await setPinned(home, basename(name), { remove });
    console.log(changed ? `${remove ? 'unpinned' : 'pinned'} ${basename(name)}` : `${basename(name)} was ${remove ? 'not pinned' : 'already pinned'}`);
    return 0;
  } catch (error) {
    if (error instanceof PinError) {
      console.error(error.message);
      return 2;
    }
    throw error;
  }
}

async function runCommand(
  values: { app?: string; case?: string; repeat?: string; 'no-checks'?: boolean },
  json: boolean,
): Promise<number> {
  let repeat = 1;
  if (values.repeat !== undefined) {
    repeat = Number(values.repeat);
    if (!Number.isInteger(repeat) || repeat < 1 || repeat > MAX_REPEAT) {
      throw new UsageError(`--repeat must be a whole number from 1 to ${MAX_REPEAT}`);
    }
  }
  const log = json ? console.error : console.log;
  log(SANDBOX_NOTE);

  const abort = new AbortController();
  for (const name of ['SIGINT', 'SIGTERM'] as const) {
    process.on(name, () => {
      console.error(`${name}: stopping`);
      abort.abort();
    });
  }

  const home = ensureHome(resolveHomeDir());
  const corpus = loadCorpus();
  const began = performance.now();
  const { outputDir, results, score: scored } = await runCorpus({
    corpus,
    home,
    repeat,
    checks: values['no-checks'] !== true,
    signal: abort.signal,
    ...(values.app === undefined ? {} : { app: values.app }),
    ...(values.case === undefined ? {} : { caseId: values.case }),
    onProgress: (event) => {
      if (event.kind === 'deps') log(`dependencies for ${event.app}: ${event.cached ? 'cached' : 'installed with npm ci --ignore-scripts'}`);
      else if (event.kind === 'done') {
        const { run } = event;
        const note = run.status === 'error' ? ` ${run.errors[0] ?? ''}` : '';
        log(`[${event.index}/${event.total}] ${run.caseId}${repeat > 1 ? ` #${run.repeat}` : ''}: ${run.status}, ${run.findings.length} finding(s), ${seconds(run.timing.totalMs)}${note}`);
      }
    },
  });

  if (json) console.log(JSON.stringify(scored, null, 2));
  else {
    console.log();
    console.log(formatSummary(scored));
    console.log();
    console.log(`wall-clock time: ${seconds(performance.now() - began)}`);
  }
  console.error(`results: ${outputDir}`);
  // Housekeeping after the results are written: the newest 20 result folders, the pinned ones, and the current dependency caches stay.
  try {
    log(describeEvalRetention(await applyEvalRetention({ home, corpus })));
  } catch (error) {
    console.error(`warning: eval retention failed: ${(error as Error).message}`);
  }
  return results.runs.some((run) => run.status === 'error') ? 2 : 0;
}

async function main(): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        app: { type: 'string' },
        case: { type: 'string' },
        repeat: { type: 'string' },
        'no-checks': { type: 'boolean' },
        json: { type: 'boolean' },
        remove: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    console.error(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    console.error(USAGE);
    return 0;
  }
  const json = values.json === true;
  const base = process.env.INIT_CWD ?? process.cwd(); // pnpm runs scripts from the package folder
  try {
    if (positionals[0] === 'pin') {
      if (positionals.length > 2 || values.app !== undefined || values.case !== undefined || values.repeat !== undefined || values['no-checks'] === true || json) {
        throw new UsageError('eval:pin takes only a result folder name and --remove');
      }
      return await pinCommand(positionals[1], values.remove === true);
    }
    if (values.remove === true) throw new UsageError('--remove only goes with eval:pin');
    if (positionals[0] === 'score') {
      if (positionals.length > 2 || values.app !== undefined || values.case !== undefined || values.repeat !== undefined || values['no-checks'] === true) {
        throw new UsageError('eval:score takes only a results.json and --json');
      }
      return scoreCommand(positionals[1], json, base);
    }
    if (positionals.length > 0) throw new UsageError(`unexpected argument "${positionals[0]}"`);
    return await runCommand(values, json);
  } catch (error) {
    if (error instanceof UsageError || error instanceof SelectionError) {
      console.error(`${error.message}\n${USAGE}`);
      return 2;
    }
    if (error instanceof DepsInstallError) {
      console.error(error.message);
      return 2;
    }
    throw error;
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(`riron eval: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  },
);
