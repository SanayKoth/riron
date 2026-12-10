import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { diffProject } from '../diff/index.js';
import { runGit } from '../git/run.js';
import { describeProbe } from '../probe/format.js';
import type { Probe } from '../probe/format.js';
import { inspectionName } from '../probe/report.js';
import type { Binding } from '../probe/run.js';
import { cloneTree } from '../run/workspace.js';
import { DepsInstallError, EVALS_DIR, ensureDeps } from './deps.js';
import { score as scoreResults } from './score.js';
import type { Score } from './score.js';
import type { CaseRun, CorpusApp, LoadedCase, LoadedCorpus, ProbeShadow, RunChecks, RunFinding, RunProbeInfo, RunResults, RunVerdict } from './types.js';
import type { Report } from '../probe/report.js';

export const RESULTS_FILE = 'results.json';
export const SCORE_FILE = 'score.json';

/** Identity for the throwaway reference commit. Passed with -c flags; no git config is ever touched. */
const GIT_IDENTITY = ['-c', 'user.name=Riron Eval', '-c', 'user.email=eval@riron.invalid', '-c', 'commit.gpgsign=false'] as const;

export type ProgressEvent =
  | { kind: 'deps'; app: string; cached: boolean }
  | { kind: 'start'; index: number; total: number; caseId: string; repeat: number }
  | { kind: 'done'; index: number; total: number; run: CaseRun };

export interface RunCorpusOptions {
  corpus: LoadedCorpus;
  /** RIRON_HOME: results go to `<home>/evals/<name>/`, the dependency cache to `<home>/evals/deps/`. */
  home: string;
  /** Only this app's cases. */
  app?: string;
  /** Only this case id. */
  caseId?: string;
  /** Default 1. */
  repeat?: number;
  /** Where temp copies and temp homes are made. Default: the OS temp folder. */
  tmpRoot?: string;
  signal?: AbortSignal;
  onProgress?: (event: ProgressEvent) => void;
  now?: Date;
  /** A folder inside the engine package, used to find the engine commit and dirty state. Default: this module's folder. */
  engineDir?: string;
  /** Run the fast checks (Task 7). Default true; `false` is `--no-checks`: only the probe stage, as in v0. */
  checks?: boolean;
}

export interface RunCorpusResult {
  outputDir: string;
  results: RunResults;
  score: Score;
}

export class SelectionError extends Error {
  override readonly name = 'SelectionError';
}

const round = (ms: number): number => Math.round(ms * 10) / 10;

/** The path actually sent: each `:param` replaced by its recorded binding value (left as a template without one). */
export function sentPathOf(path: string, probeId: string, bindings: readonly Binding[]): string {
  const [pathPart = '', ...query] = path.split('?');
  const values = new Map(bindings.filter((binding) => binding.probeId === probeId).map((binding) => [binding.param, binding.value]));
  const filled = pathPart
    .split('/')
    .map((segment) => {
      const value = segment.startsWith(':') ? values.get(segment.slice(1)) : undefined;
      return value === undefined ? segment : encodeURIComponent(value);
    })
    .join('/');
  return [filled, ...query].join('?');
}

function describeProbeId(report: Report, probeId: string): string {
  const found = report.results.find((entry) => entry.probeId === probeId);
  return found === undefined ? probeId : describeProbe(found.probe);
}

function probeInfo(probe: Probe, bindings: readonly Binding[]): RunProbeInfo {
  const description = describeProbe(probe);
  return probe.kind === 'http'
    ? { description, kind: 'http', method: probe.request.method, path: probe.request.path, sentPath: sentPathOf(probe.request.path, probe.id, bindings) }
    : { description, kind: 'cli', bin: probe.command.bin, args: [...probe.command.args] };
}

/** Picks the cases named by the options; throws SelectionError when nothing matches. */
export function selectCases(corpus: LoadedCorpus, options: { app?: string; caseId?: string }): LoadedCase[] {
  if (options.app !== undefined && !corpus.apps.some((app) => app.name === options.app)) {
    throw new SelectionError(`no app called "${options.app}" (apps: ${corpus.apps.map((app) => app.name).join(', ')})`);
  }
  if (options.caseId !== undefined && !corpus.cases.some((testCase) => testCase.id === options.caseId)) {
    throw new SelectionError(`no case called "${options.caseId}"`);
  }
  const selected = corpus.cases.filter(
    (testCase) => (options.app === undefined || testCase.app === options.app) && (options.caseId === undefined || testCase.id === options.caseId),
  );
  if (selected.length === 0) throw new SelectionError('no case matches --app and --case together');
  return selected;
}

/** The nearest folder at or above `start` that holds a package.json (the engine package); `start` itself when none does. */
function packageRootOf(start: string): string {
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    if (dirname(dir) === dir) return start;
  }
}

/**
 * The engine's git commit, and whether anything in the whole engine package (not just this folder)
 * has uncommitted changes. `start` is a folder inside the package; default: this module's folder.
 */
export async function engineInfo(start: string = dirname(fileURLToPath(import.meta.url))): Promise<{ commit: string; dirty: boolean }> {
  const cwd = packageRootOf(start);
  try {
    const head = await runGit(['rev-parse', 'HEAD'], { cwd });
    const status = await runGit(['status', '--porcelain', '--', '.'], { cwd });
    return { commit: head.stdout.trim(), dirty: status.stdout.trim() !== '' };
  } catch {
    return { commit: 'unknown', dirty: false };
  }
}

/** Copies the base app (without node_modules), clones the cached node_modules in, commits it as the reference. */
async function prepareProject(appSource: string, nodeModules: string, projectRoot: string): Promise<void> {
  await cp(appSource, projectRoot, {
    recursive: true,
    filter: (source) => basename(source) !== 'node_modules' && basename(source) !== '.DS_Store',
  });
  await cloneTree(nodeModules, join(projectRoot, 'node_modules'));
  await runGit(['init', '-q', '--template=', '-b', 'main'], { cwd: projectRoot });
  await runGit(['add', '-A'], { cwd: projectRoot });
  await runGit([...GIT_IDENTITY, 'commit', '-q', '--no-verify', '-m', 'base'], { cwd: projectRoot });
}

/** The per-case record of the fast checks, from the report's `checks` section. */
export function checksRecord(report: Pick<Report, 'checks' | 'probesSkipped'>): RunChecks | undefined {
  const section = report.checks;
  if (section === undefined) return undefined;
  const signals = [...new Set(section.checks.flatMap((entry) => entry.signals.map((signal) => signal.kind)))];
  return {
    status: section.status,
    ...(section.reason === undefined ? {} : { reason: section.reason }),
    latencyMs: section.timing.latencyMs ?? section.timing.totalMs,
    cache: { hits: section.cache.hits, needed: section.cache.needed },
    ...(section.dependencies === undefined
      ? {}
      : { dependencies: { verified: section.dependencies.verified, manager: section.dependencies.manager, ...(section.dependencies.reason === undefined ? {} : { reason: section.dependencies.reason }) } }),
    perCheck: section.checks.map((entry) => ({
      id: entry.id,
      verdict: entry.verdict,
      referenceMs: entry.reference?.cached === true ? 0 : (entry.reference?.durationMs ?? 0),
      nextMs: entry.next?.durationMs ?? 0,
      referenceCached: entry.reference?.cached === true,
      ...(entry.relatedTests === undefined ? {} : { relatedTests: entry.relatedTests }),
    })),
    signals,
    ...(report.probesSkipped === undefined ? {} : { probesSkipped: report.probesSkipped }),
  };
}

async function runOne(
  testCase: LoadedCase,
  repeat: number,
  app: CorpusApp,
  appSource: string,
  nodeModules: string,
  options: { tmpRoot: string; checks: boolean; checkCacheDir: string; signal?: AbortSignal },
): Promise<CaseRun> {
  const began = performance.now();
  const errors: string[] = [];
  let setupMs = 0;
  let diffMs = 0;
  let tempDir: string | undefined;
  try {
    tempDir = await realpath(await mkdtemp(join(options.tmpRoot, 'riron-eval-')));
    const projectRoot = join(tempDir, 'app');
    const home = join(tempDir, 'home');
    await mkdir(home, { mode: 0o700 });
    await prepareProject(appSource, nodeModules, projectRoot);
    if (testCase.dependencyChange !== undefined && options.checks) {
      // An earlier turn: the reference (the committed base app, with its own dependencies) was checked, so its results are cached.
      await diffProject({
        home,
        projectRoot,
        recipe: app.recipe,
        checks: true,
        checksOnly: true,
        checkOptions: { cacheDir: options.checkCacheDir },
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    }
    if (testCase.patchPath !== null) await runGit(['apply', testCase.patchPath], { cwd: projectRoot });
    if (testCase.dependencyChange === 'installed') {
      // What the agent did: an install of the new lockfile (npm ci --ignore-scripts; scripts never run), made in this case's own temp
      // folder, never in the app or the user's project. The finished tree is moved, not cloned: a clone gives every folder a new
      // mtime, and npm's hidden lockfile would then look older than the folders (it is the mtime rule Riron checks).
      const installed = await ensureDeps({ app: app.name, appDir: projectRoot, home: join(tempDir, 'install') });
      await rm(join(projectRoot, 'node_modules'), { recursive: true, force: true });
      await rename(installed.nodeModules, join(projectRoot, 'node_modules'));
    }
    setupMs = performance.now() - began;

    const diffStart = performance.now();
    const result = await diffProject({
      home,
      projectRoot,
      recipe: app.recipe,
      checks: options.checks,
      checkOptions: { cacheDir: options.checkCacheDir },
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    diffMs = performance.now() - diffStart;

    const report = result.report;
    const findings: RunFinding[] = report.findings.map((finding) => ({
      kind: finding.kind,
      ...(Array.isArray(finding.evidence.checks) ? { checks: (finding.evidence.checks as unknown[]).map(String) } : {}),
      ...(Array.isArray(finding.evidence.items) ? { items: (finding.evidence.items as unknown[]).map(String) } : {}),
      ...(finding.probeId === undefined ? {} : { probeId: finding.probeId }),
      ...(finding.probe === undefined ? {} : { probe: probeInfo(finding.probe, report.bindings) }),
      summary: finding.summary,
    }));
    // The fast checks skip the probe stage when they find a regression. To say which stage catches a bug,
    // run the probe stage alone on the same change (eval only; the result is recorded, never scored as the run).
    let probeShadow: ProbeShadow | undefined;
    if (options.checks && report.probesSkipped === 'fast-check failure') {
      const shadow = await diffProject({
        home,
        projectRoot,
        recipe: app.recipe,
        checks: false,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
      probeShadow = {
        status: shadow.report.status,
        findings: shadow.report.findings.map((finding) => ({
          kind: finding.kind,
          ...(finding.probeId === undefined ? {} : { probeId: finding.probeId }),
          ...(finding.probe === undefined ? {} : { probe: probeInfo(finding.probe, shadow.report.bindings) }),
          summary: finding.summary,
        })),
      };
    }
    const verdicts: RunVerdict[] = report.results.map((entry) => ({
      probeId: entry.probeId,
      probe: probeInfo(entry.probe, report.bindings),
      verdict: entry.verdict,
    }));
    errors.push(...report.warnings.map((warning) => `warning: ${warning}`));
    return {
      caseId: testCase.id,
      repeat,
      status: report.status,
      ...(report.reason === undefined ? {} : { reason: report.reason }),
      findings,
      verdicts,
      ...(report.restarts === undefined
        ? {}
        : {
            restarts: report.restarts.map((restart) => ({
              endedDuring: describeProbeId(report, restart.endedDuring),
              outcome: restart.outcome,
              ...(restart.number === undefined ? {} : { number: restart.number }),
              probesRun: restart.probesRun,
              probesNotRun: restart.probesNotRun,
            })),
          }),
      timing: { totalMs: round(performance.now() - began), setupMs: round(setupMs), diffMs: round(diffMs), engineMs: report.timing.totalMs },
      ...(checksRecord(report) === undefined ? {} : { checks: checksRecord(report) as RunChecks }),
      ...(probeShadow === undefined ? {} : { probeShadow }),
      errors,
    };
  } catch (error) {
    if (options.signal?.aborted === true) throw error;
    errors.push(error instanceof Error ? error.message : String(error));
    return {
      caseId: testCase.id,
      repeat,
      status: 'error',
      findings: [],
      verdicts: [],
      timing: { totalMs: round(performance.now() - began), setupMs: round(setupMs), diffMs: round(diffMs) },
      errors,
    };
  } finally {
    if (tempDir !== undefined) await rm(tempDir, { recursive: true, force: true });
  }
}

/**
 * Runs every selected case (each repeat) through `diffProject` on a fresh git copy of its base
 * app, with the case's patch applied as an uncommitted change and a fresh temp Riron home. Writes
 * `results.json` and `score.json` to `<home>/evals/<name>/`. Never writes into the repository.
 * Throws DepsInstallError when an app's dependencies cannot be installed.
 */
export async function runCorpus(options: RunCorpusOptions): Promise<RunCorpusResult> {
  const repeat = options.repeat ?? 1;
  if (!Number.isInteger(repeat) || repeat < 1) throw new SelectionError('repeat must be a whole number, 1 or more');
  const cases = selectCases(options.corpus, {
    ...(options.app === undefined ? {} : { app: options.app }),
    ...(options.caseId === undefined ? {} : { caseId: options.caseId }),
  });
  const tmpRoot = options.tmpRoot ?? tmpdir();
  const startedAt = (options.now ?? new Date()).toISOString();
  const engine = await engineInfo(options.engineDir);

  const deps = new Map<string, string>();
  for (const name of [...new Set(cases.map((testCase) => testCase.app))]) {
    const app = options.corpus.apps.find((entry) => entry.name === name) as CorpusApp;
    const ensured = await ensureDeps({ app: name, appDir: join(options.corpus.rootDir, app.dir), home: options.home });
    deps.set(name, ensured.nodeModules);
    options.onProgress?.({ kind: 'deps', app: name, cached: ensured.cached });
  }

  // The reference's check results are cached per tree. Every case copy lives in a new temp folder,
  // which would be a new project each time; one cache folder per app stands for "the same project
  // across turns", where the reference (the committed base app) does not change.
  const checks = options.checks !== false;
  const checkCacheRoot = await mkdtemp(join(tmpRoot, 'riron-eval-checks-'));

  const total = cases.length * repeat;
  const runs: CaseRun[] = [];
  let index = 0;
  try {
    for (const testCase of cases) {
      const app = options.corpus.apps.find((entry) => entry.name === testCase.app) as CorpusApp;
      for (let n = 1; n <= repeat; n += 1) {
        if (options.signal?.aborted === true) throw new Error('interrupted');
        index += 1;
        options.onProgress?.({ kind: 'start', index, total, caseId: testCase.id, repeat: n });
        const run = await runOne(testCase, n, app, join(options.corpus.rootDir, app.dir), deps.get(testCase.app) as string, {
          tmpRoot,
          checks,
          checkCacheDir: join(checkCacheRoot, app.name),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
        runs.push(run);
        options.onProgress?.({ kind: 'done', index, total, run });
      }
    }
  } finally {
    await rm(checkCacheRoot, { recursive: true, force: true });
  }

  const results: RunResults = {
    corpusVersion: options.corpus.version,
    engineCommit: engine.dirty ? `${engine.commit}+uncommitted-changes` : engine.commit,
    node: process.version,
    startedAt,
    options: {
      ...(options.app === undefined ? {} : { app: options.app }),
      ...(options.caseId === undefined ? {} : { case: options.caseId }),
      repeat,
      checks,
    },
    runs,
  };
  const scored = scoreResults(results, options.corpus);

  const outputDir = join(resolve(options.home), EVALS_DIR, inspectionName(options.now, randomBytes(4).toString('hex')));
  await mkdir(outputDir, { recursive: true });
  await writeFile(join(outputDir, RESULTS_FILE), `${JSON.stringify(results, null, 2)}\n`);
  await writeFile(join(outputDir, SCORE_FILE), `${JSON.stringify(scored, null, 2)}\n`);
  return { outputDir, results, score: scored };
}

export { DepsInstallError };
