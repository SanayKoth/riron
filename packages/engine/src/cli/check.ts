import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { exitCodeForChecks, formatChecks } from '../checks/format.js';
import { diffProject } from '../diff/index.js';
import { ensureHome, resolveHomeDir } from '../home/index.js';
import { MAX_CONCURRENCY } from '../probe/differential.js';
import { reapStaleRuns, validateRecipe } from '../run/index.js';
import type { Recipe } from '../run/index.js';

const USAGE = 'Usage (from packages/engine): pnpm run check <projectRoot> [--reference <rev>] [--recipe <file>] [--concurrency N] [--json]';
const SANDBOX_NOTE = 'Note: checks run the project\'s own scripts and are not sandboxed; only run projects you trust.';

/** The checks need no start command; a recipe file is only read for its `checks` time limits and `memoryLimitMb`. */
const PLACEHOLDER_RECIPE: Recipe = { command: ['true'], ready: { kind: 'http' } };

async function main(): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        reference: { type: 'string' },
        recipe: { type: 'string' },
        concurrency: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    console.error(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [projectArg, ...extra] = positionals;
  if (values.help || projectArg === undefined || extra.length > 0) {
    console.error(USAGE);
    return values.help ? 0 : 2;
  }
  let concurrency = 1;
  if (values.concurrency !== undefined) {
    concurrency = Number(values.concurrency);
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) {
      console.error(`--concurrency must be a whole number from 1 to ${MAX_CONCURRENCY}\n${USAGE}`);
      return 2;
    }
  }
  const json = values.json === true;
  (json ? console.error : console.log)(SANDBOX_NOTE);

  // pnpm runs scripts from the package folder; INIT_CWD is where the user actually typed it.
  const base = process.env.INIT_CWD ?? process.cwd();
  const projectRoot = resolve(base, projectArg);
  const home = ensureHome(resolveHomeDir());
  const abort = new AbortController();
  for (const name of ['SIGINT', 'SIGTERM'] as const) {
    process.on(name, () => {
      console.error(`${name}: stopping`);
      abort.abort();
    });
  }
  const reaped = await reapStaleRuns(home);
  for (const runId of reaped.killed) console.error(`reaped stale run ${runId}`);

  let recipe = PLACEHOLDER_RECIPE;
  if (values.recipe !== undefined) {
    const given = validateRecipe(JSON.parse(readFileSync(resolve(base, values.recipe), 'utf8')));
    recipe = { ...PLACEHOLDER_RECIPE, ...(given.checks === undefined ? {} : { checks: given.checks }), ...(given.memoryLimitMb === undefined ? {} : { memoryLimitMb: given.memoryLimitMb }) };
  }

  const result = await diffProject({
    home,
    projectRoot,
    recipe,
    concurrency,
    checksOnly: true,
    signal: abort.signal,
    ...(values.reference === undefined ? {} : { rev: values.reference }),
  });
  const { report } = result;
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`reference: ${report.reference.rev} (tree ${report.reference.treeId}); new: working tree (tree ${report.next.treeId})`);
    if (report.checks !== undefined) for (const line of formatChecks(report.checks)) console.log(line);
    console.log(`suspected findings: ${report.findings.length}`);
    for (const finding of report.findings) {
      console.log(`  - [suspected, ${finding.evidenceLevel}] ${finding.summary}`);
      const items = finding.evidence.items;
      if (Array.isArray(items)) for (const item of items.slice(0, 5)) console.log(`      ${String(item)}`);
      const errorLine = finding.evidence.firstErrorLine;
      if (typeof errorLine === 'string' && errorLine !== '') console.log(`      error: ${errorLine.replace(/\r?\n/g, '\\n')}`);
    }
    console.log(`total: ${report.timing.totalMs} ms`);
    console.log(`report: ${result.reportPath}`);
  }
  for (const warning of result.warnings) console.error(`warning: ${warning}`);
  return exitCodeForChecks(report.checks, report.findings.length);
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(`riron check: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2; // 1 is reserved for suspected findings
  },
);
