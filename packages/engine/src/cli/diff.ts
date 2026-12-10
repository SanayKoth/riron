import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { diffProject } from '../diff/index.js';
import { ensureHome, resolveHomeDir } from '../home/index.js';
import { VERDICTS } from '../probe/compare.js';
import { describeProbe, validateProbeFile } from '../probe/format.js';
import type { Probe } from '../probe/format.js';
import { formatChecks } from '../checks/format.js';
import { describeRestart, exitCodeFor } from '../probe/report.js';
import type { Report } from '../probe/report.js';
import { MAX_CONCURRENCY } from '../probe/differential.js';
import { reapStaleRuns, suggestNodeRecipe, validateRecipe } from '../run/index.js';
import type { Recipe } from '../run/index.js';

const USAGE =
  'Usage (from packages/engine): pnpm run diff <projectRoot> [--reference <rev>] [--recipe <file>] [--probes <file>] [--concurrency N] [--no-checks] [--json]';
const SANDBOX_NOTE = 'Note: runs are not sandboxed; only run projects you trust.';
const MAX_SHOWN_DIFFERENCES = 3;
const LOG_LINES = 20;

class UsageError extends Error {}

function lastLines(text: string, count: number): string {
  return text.replace(/\n$/, '').split('\n').slice(-count).join('\n');
}

function indent(text: string, prefix = '    '): string {
  return text.split('\n').map((line) => `${prefix}${line}`).join('\n');
}

function oneLine(text: string): string {
  return text.replace(/\r?\n/g, '\\n');
}

function printReport(report: Report, path: string): void {
  const out = (line = ''): void => console.log(line);
  if (report.probesSkipped === undefined) {
    out(`discovered: ${report.discovery.routes} routes, ${report.discovery.pages} pages, ${report.discovery.bins} bins`);
    out(`probes: ${report.coverage.probes}`);
  } else {
    out(`probes: skipped (${report.probesSkipped})`);
  }
  for (const warning of report.warnings) out(`warning: ${warning}`);
  out(`reference: ${report.reference.rev} (tree ${report.reference.treeId}); new: working tree (tree ${report.next.treeId})`);
  if (report.checks !== undefined) for (const line of formatChecks(report.checks)) out(line);
  for (const run of report.runs) {
    const timing = report.timing.runs.find((t) => t.name === run.name);
    const times = timing === undefined ? '' : `; start ${timing.startMs} ms, probes ${timing.probeMs} ms, total ${timing.totalMs} ms`;
    out(`run ${run.name}: ${run.status}${times}`);
  }
  if (report.status === 'could-not-verify') out(`could not verify: ${report.reason ?? 'unknown reason'}`);
  for (const warning of report.runs.flatMap((run) => run.warnings)) out(`warning: ${warning}`);

  const counts = VERDICTS.filter((verdict) => report.coverage.byVerdict[verdict] !== undefined).map(
    (verdict) => `${verdict} ${report.coverage.byVerdict[verdict]}`,
  );
  out(`coverage: ${counts.length === 0 ? 'no probes compared' : counts.join(', ')}; reference answered 404 for ${report.coverage.referenceNotFound}`);

  out(`suspected findings: ${report.findings.length}`);
  for (const finding of report.findings) {
    const detail = finding.kind === 'new-version-fails-to-start' && report.reason !== undefined ? `${finding.summary}: ${report.reason}` : finding.summary;
    out(`  - [suspected, ${finding.evidenceLevel}] ${detail}`);
    const errorLine = finding.evidence.firstErrorLine;
    if (typeof errorLine === 'string' && errorLine !== '') out(indent(`error: ${oneLine(errorLine)}`));
    if (finding.kind === 'check-regression') {
      const items = finding.evidence.items;
      if (Array.isArray(items)) for (const item of items.slice(0, 5)) out(indent(String(item)));
    } else if (finding.kind === 'new-version-fails-to-start') {
      const tail = finding.evidence.logTail;
      if (typeof tail === 'string' && tail !== '') out(indent(`last log lines:\n${lastLines(tail, LOG_LINES)}`));
    } else {
      const log = (finding.evidence.log as string[] | undefined) ?? [];
      if (log.length > 0) out(indent(`app log during the probe:\n${log.slice(-5).join('\n')}`));
    }
  }

  const labelOf = (probeId: string): string => {
    const found = report.results.find((result) => result.probeId === probeId);
    return found === undefined ? probeId : `\`${describeProbe(found.probe)}\``;
  };
  for (const restart of report.restarts ?? []) out(`restart: ${describeRestart(restart, labelOf(restart.endedDuring))}`);
  const notRun = report.results.filter((result) => result.verdict === 'not-run');
  if (notRun.length > 0) {
    out(`not run (not findings): ${notRun.length}`);
    for (const result of notRun) out(`  - ${describeProbe(result.probe)}: ${result.details.note ?? 'not run'}`);
  }

  const changed = report.results.filter((result) => result.verdict === 'changed');
  out(`changes (not findings until AI judging and the gate): ${changed.length}`);
  for (const result of changed) {
    out(`  - ${describeProbe(result.probe)}`);
    const diffs = result.details.differences ?? [];
    for (const diff of diffs.slice(0, MAX_SHOWN_DIFFERENCES)) {
      out(`      ${diff.field}: reference ${oneLine(diff.reference)} -> new ${oneLine(diff.next)}`);
    }
    if (diffs.length > MAX_SHOWN_DIFFERENCES) out(`      ... and ${diffs.length - MAX_SHOWN_DIFFERENCES} more`);
  }
  out(`total: ${report.timing.totalMs} ms`);
  out(`report: ${path}`);
}

async function main(): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        reference: { type: 'string' },
        recipe: { type: 'string' },
        probes: { type: 'string' },
        concurrency: { type: 'string' },
        'no-checks': { type: 'boolean' },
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

  let recipe: Recipe;
  if (values.recipe !== undefined) {
    recipe = validateRecipe(JSON.parse(readFileSync(resolve(base, values.recipe), 'utf8')));
  } else {
    const suggestion = suggestNodeRecipe(projectRoot);
    if (!json) for (const reason of suggestion.reasons) console.log(`recipe: ${reason}`);
    if (suggestion.recipe === null) throw new UsageError('No recipe could be guessed; pass one with --recipe <file.json>.');
    recipe = suggestion.recipe;
  }

  let probes: Probe[] | undefined;
  if (values.probes !== undefined) {
    probes = validateProbeFile(JSON.parse(readFileSync(resolve(base, values.probes), 'utf8')));
  }

  const result = await diffProject({
    home,
    projectRoot,
    recipe,
    concurrency,
    checks: values['no-checks'] !== true,
    signal: abort.signal,
    ...(values.reference === undefined ? {} : { rev: values.reference }),
    ...(probes === undefined ? {} : { probes }),
  });
  if (json) {
    console.log(JSON.stringify(result.report, null, 2));
  } else {
    printReport(result.report, result.reportPath);
  }
  for (const warning of result.warnings) console.error(`warning: ${warning}`);
  return exitCodeFor(result.report);
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(`riron diff: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2; // 1 is reserved for suspected findings
  },
);
