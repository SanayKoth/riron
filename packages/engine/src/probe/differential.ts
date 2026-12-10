import { basename } from 'node:path';
import type { ChecksSection } from '../checks/types.js';
import { startApp } from '../run/harness.js';
import type { AppHandle, StartResult } from '../run/harness.js';
import type { Recipe } from '../run/recipe.js';
import { compareDependencies } from '../run/workspace.js';
import { projectFolderName } from '../watch/index.js';
import { VERDICTS, compareRun } from './compare.js';
import type { ProbeNoise, RestartSegment, Verdict } from './compare.js';
import { discoverTargets, readPackageBins, unionTargets } from './discover.js';
import type { FoundIn, Targets } from './discover.js';
import { ProbeValidationError, describeProbe, validateProbe } from './format.js';
import type { Probe } from './format.js';
import { generateProbes } from './generate.js';
import { MAX_RESTARTS, writeInspection } from './report.js';
import type { Finding, Report, ReportStatus, Restart, RunName, RunObservations, RunStart, RunTiming, WrittenReport } from './report.js';
import { firstErrorLine, runIdentity, runProbes } from './run.js';
import type { Binding, Observation, RunIdentity } from './run.js';

export const DEPENDENCIES_CHANGED_REASON = 'dependencies changed; probes need the reference app, which cannot start without its own dependencies (Riron runs no installs)';
export const MAX_CONCURRENCY = 3;

export interface DifferentialOptions {
  home: string;
  projectRoot: string;
  referenceExportDir: string;
  newExportDir: string;
  recipe: Recipe;
  /** Probes from a file. Without them, probes are discovered and generated. */
  probes?: Probe[];
  /** How many of the three runs are alive at once. Default 1, at most 3. */
  concurrency?: number;
  maxProbes?: number;
  /** For the report; the tree IDs default to the export folder names. */
  referenceRev?: string;
  referenceTreeId?: string;
  newTreeId?: string;
  baseEnv?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** `performance.now()` at the start of the whole job, so the total covers the exports too. */
  startedAt?: number;
  /** Warnings to carry into the report (for example from the snapshot). */
  warnings?: string[];
  now?: Date;
  /** The fast checks of Task 7 (already run), and the findings they produced. They go into the report. */
  checks?: ChecksSection;
  checkFindings?: Finding[];
  /**
   * Do not run the probe stage; write the report with the checks only. `skipped` is for a change
   * that needs no inspection at all (documentation only).
   */
  skipProbes?: { status: 'compared' | 'skipped'; reason: string };
}

export interface DifferentialResult extends WrittenReport {
  report: Report;
}

interface RunOutcome {
  name: RunName;
  start: RunStart;
  startResult: StartResult;
  timing: RunTiming;
  observations?: Observation[];
  bindings?: Binding[];
  identity?: RunIdentity;
  /** The index (in the probes this run was given) of the probe during which the app ended; only for a run that stops there. */
  crashedAt?: number;
}

const dataOf = (outcome: RunOutcome) => ({
  run: outcome.identity as RunIdentity,
  observations: outcome.observations ?? [],
});

const round = (ms: number): number => Math.round(ms * 10) / 10;

function startRecord(name: RunName, result: StartResult, pid: number): RunStart {
  return {
    name,
    status: result.status,
    runId: result.runId,
    port: result.port,
    pid,
    ...(result.reason === undefined ? {} : { reason: result.reason }),
    ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
    ...(result.signal === undefined ? {} : { signal: result.signal }),
    ...(result.status === 'ready' ? {} : { logTail: result.logTail }),
    warnings: result.warnings,
    ...(result.suspendedMs === undefined ? {} : { suspendedMs: result.suspendedMs }),
  };
}

function lastLine(text: string): string {
  const lines = text.trim().split('\n').filter((line) => line.trim() !== '');
  return lines.at(-1) ?? '';
}

/** `{ firstErrorLine }` when the start log has an error line, else nothing. */
export function startErrorLine(logTail: string | undefined): { firstErrorLine?: string } {
  const line = firstErrorLine((logTail ?? '').split('\n'));
  return line === undefined ? {} : { firstErrorLine: line };
}

function describeStart(subject: string, start: RunStart): string {
  if (start.status === 'could-not-verify') return `the ${subject} could not be verified: ${start.reason ?? 'unknown reason'}`;
  const detail = start.reason ?? lastLine(start.logTail ?? '');
  const exit = start.exitCode !== undefined && start.exitCode !== null ? `, exit code ${start.exitCode}` : '';
  return `the ${subject} did not start (${start.status}${exit})${detail === '' ? '' : `: ${detail}`}`;
}

function checkBins(probes: readonly Probe[], exportDirs: readonly string[]): void {
  const declared = new Set(exportDirs.flatMap((dir) => readPackageBins(dir).map((bin) => bin.name)));
  for (const probe of probes) {
    if (probe.kind === 'cli' && !declared.has(probe.command.bin)) {
      throw new ProbeValidationError(
        `Invalid probe "${probe.id}": "${probe.command.bin}" is not a "bin" declared in package.json (Riron never looks a program up on PATH)`,
      );
    }
  }
}

async function pool<T>(tasks: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results: T[] = new Array<T>(tasks.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (nextIndex < tasks.length) {
      const index = nextIndex++;
      results[index] = await (tasks[index] as () => Promise<T>)();
    }
  });
  const settled = await Promise.allSettled(workers); // never leave a started app behind
  for (const outcome of settled) if (outcome.status === 'rejected') throw outcome.reason;
  return results;
}

/**
 * Starts the reference twice and the new version once (each in a fresh run copy), runs every
 * probe on each, learns noise from the two reference runs and reports what differs in the new
 * version. Runs are sequential unless `concurrency` allows more.
 */
export async function runDifferential(options: DifferentialOptions): Promise<DifferentialResult> {
  const t0 = options.startedAt ?? performance.now();
  const concurrency = options.concurrency ?? 1;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) {
    throw new Error(`concurrency must be a whole number from 1 to ${MAX_CONCURRENCY}`);
  }
  const warnings: string[] = [...(options.warnings ?? [])];

  // 0. the probe stage may be skipped (a fast-check failure, or nothing to inspect)
  const skipped = options.skipProbes;

  // 1. discover and generate
  let probes: Probe[];
  let origins: Record<string, FoundIn> = {};
  let targets: Targets = { routes: [], pages: [], bins: [], warnings: [] };
  if (skipped !== undefined) {
    probes = [];
  } else if (options.probes !== undefined) {
    const ids = new Set<string>();
    probes = options.probes.map((probe) => {
      const valid = validateProbe(probe);
      if (ids.has(valid.id)) throw new ProbeValidationError(`Invalid probe: duplicate id "${valid.id}"`);
      ids.add(valid.id);
      return valid;
    });
  } else {
    targets = unionTargets(discoverTargets(options.referenceExportDir), discoverTargets(options.newExportDir));
    const generated = generateProbes(targets, options.maxProbes === undefined ? {} : { maxProbes: options.maxProbes });
    probes = generated.probes;
    origins = generated.origins;
    warnings.push(...targets.warnings, ...generated.warnings);
  }
  if (skipped === undefined) checkBins(probes, [options.referenceExportDir, options.newExportDir]);
  const probeById = new Map(probes.map((probe) => [probe.id, probe]));

  const referenceInfo = {
    rev: options.referenceRev ?? 'unknown',
    treeId: options.referenceTreeId ?? basename(options.referenceExportDir),
    exportDir: options.referenceExportDir,
  };
  const nextInfo = { treeId: options.newTreeId ?? basename(options.newExportDir), exportDir: options.newExportDir };
  const discovery = { routes: targets.routes.length, pages: targets.pages.length, bins: targets.bins.length };
  const projectName = projectFolderName(options.projectRoot);

  // Runs started again after the new version's app ended during probing (see `execute`), and what became of them.
  const restartRuns: RunOutcome[] = [];
  const restarts: Restart[] = [];
  const restartSegments: RestartSegment[] = [];
  const notRun: Record<string, string> = {};

  const finish = async (
    status: ReportStatus,
    parts: {
      reason?: string;
      outcomes?: RunOutcome[];
      results?: Report['results'];
      noise?: ProbeNoise[];
      findings?: Finding[];
      warnings?: string[];
    },
  ): Promise<DifferentialResult> => {
    const outcomes = [...(parts.outcomes ?? []), ...restartRuns];
    const results = parts.results ?? [];
    const byVerdict: Partial<Record<Verdict, number>> = {};
    for (const verdict of VERDICTS) {
      const count = results.filter((result) => result.verdict === verdict).length;
      if (count > 0) byVerdict[verdict] = count;
    }
    const refA = outcomes.find((outcome) => outcome.name === 'reference-a');
    const referenceNotFound = (refA?.observations ?? []).filter(
      (o) => o.status === 404 && probeById.get(o.probeId)?.source !== 'generated:notfound',
    ).length;
    const noise = parts.noise ?? [];
    // A probe during which the machine slept: the measurement is recorded, the verdict rules are unchanged.
    const sleepWarnings = outcomes.flatMap((outcome) =>
      (outcome.observations ?? [])
        .filter((observation) => observation.suspendedMs !== undefined)
        .map((observation) => `the machine was suspended for about ${Math.round((observation.suspendedMs as number) / 1000)} s during probe ${observation.probeId} of run ${outcome.name}; that time is not counted against the probe's time limit`),
    );
    const report: Report = {
      status,
      ...(parts.reason === undefined ? {} : { reason: parts.reason }),
      reference: referenceInfo,
      next: nextInfo,
      findings: parts.findings ?? [],
      results,
      bindings: refA?.bindings ?? [],
      coverage: { probes: probes.length, byVerdict, referenceNotFound },
      timing: { runs: outcomes.map((outcome) => outcome.timing), totalMs: round(performance.now() - t0) },
      noiseSummary: { probesWithNoise: noise.length, noise },
      discovery,
      runs: outcomes.map((outcome) => outcome.start),
      ...(restarts.length === 0 ? {} : { restarts }),
      warnings: [...warnings, ...(parts.warnings ?? []), ...sleepWarnings],
      ...(options.checks === undefined ? {} : { checks: options.checks }),
      ...(options.skipProbes === undefined ? {} : { probesSkipped: options.skipProbes.reason }),
    };
    const observations: RunObservations[] = outcomes.flatMap((outcome) =>
      outcome.observations === undefined ? [] : [{ name: outcome.name, observations: outcome.observations }],
    );
    const written = await writeInspection({
      home: options.home,
      projectName,
      report,
      probes,
      observations,
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    return { ...written, report };
  };

  if (skipped !== undefined) {
    return finish(skipped.status, { reason: skipped.reason, findings: options.checkFindings ?? [] });
  }

  // 2. dependencies, before any app starts
  const differing = [
    ...compareDependencies(options.referenceExportDir, options.newExportDir).map((w) =>
      w.replace('between the export and the project', 'between the reference and the new version'),
    ),
    ...compareDependencies(options.newExportDir, options.projectRoot),
  ];
  if (differing.length > 0) {
    return finish('could-not-verify', { reason: DEPENDENCIES_CHANGED_REASON, warnings: differing });
  }

  // 3. the three runs
  let resolvePaths: (paths: Record<string, string> | null) => void = () => undefined;
  const pathsFromA = new Promise<Record<string, string> | null>((resolve) => {
    resolvePaths = resolve;
  });
  let referenceFailed = false;

  /** Starts the app in a fresh run copy, lets `work` run probes on it, stops it, and records the start and the timing. */
  const launch = async (
    name: RunName,
    exportDir: string,
    work: (handle: AppHandle) => Promise<{ observations: Observation[]; bindings: Binding[]; crashedAt?: number } | undefined>,
  ): Promise<RunOutcome> => {
    const began = performance.now();
    let handle: AppHandle | undefined;
    let probeMs = 0;
    let stopMs = 0;
    let ran: { observations: Observation[]; bindings: Binding[]; crashedAt?: number } | undefined;
    let identity: RunIdentity | undefined;
    let startResult: StartResult | undefined;
    let startMs = 0;
    try {
      handle = await startApp({
        home: options.home,
        exportDir,
        projectRoot: options.projectRoot,
        recipe: options.recipe,
        ...(options.baseEnv === undefined ? {} : { baseEnv: options.baseEnv }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
      startResult = handle.result;
      startMs = performance.now() - began;
      if (startResult.status === 'ready') {
        identity = runIdentity(handle);
        const probeStart = performance.now();
        ran = await work(handle);
        if (ran !== undefined) probeMs = performance.now() - probeStart;
      }
    } finally {
      if (handle !== undefined) {
        const stopStart = performance.now();
        await handle.stop();
        stopMs = performance.now() - stopStart;
      }
    }
    const result = startResult as StartResult;
    const pid = handle?.pid ?? 0;
    return {
      name,
      start: startRecord(name, result, pid),
      startResult: result,
      timing: {
        name,
        startMs: round(startMs),
        probeMs: round(probeMs),
        stopMs: round(stopMs),
        totalMs: round(performance.now() - began),
      },
      ...(ran === undefined ? {} : { observations: ran.observations, bindings: ran.bindings }),
      ...(ran?.crashedAt === undefined ? {} : { crashedAt: ran.crashedAt }),
      ...(identity === undefined ? {} : { identity }),
    };
  };

  const probeRunOptions = (fixedPaths: Record<string, string> | undefined, stopOnCrash: boolean) => ({
    recipe: options.recipe,
    ...(options.baseEnv === undefined ? {} : { baseEnv: options.baseEnv }),
    ...(fixedPaths === undefined ? {} : { fixedPaths }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(stopOnCrash ? { stopOnCrash } : {}),
  });

  /**
   * The new version's app ended during a probe and probes remain: start it again (a fresh run copy)
   * and run the rest, together with a fresh reference app that runs the same probes from the same
   * seed state, both sending the identical (fixed) requests. At most MAX_RESTARTS restart points. What
   * cannot run becomes `not-run`, never a finding.
   */
  const restartLoop = async (first: RunOutcome, fixedPaths: Record<string, string>): Promise<void> => {
    const isAborted = (): boolean => options.signal?.aborted === true;
    let segment = first;
    let from = 0; // the index of the first probe the current segment ran
    let used = 0;
    const markNotRun = (remaining: readonly Probe[], reason: string): void => {
      for (const probe of remaining) notRun[probe.id] = reason;
    };
    while (segment.crashedAt !== undefined && !isAborted()) {
      const crashIndex = from + segment.crashedAt;
      const endedDuring = (probes[crashIndex] as Probe).id;
      const next = crashIndex + 1;
      const remaining = probes.slice(next);
      if (remaining.length === 0) return;
      if (used >= MAX_RESTARTS) {
        markNotRun(remaining, 'app ended');
        restarts.push({ endedDuring, outcome: 'cap-reached', cap: MAX_RESTARTS, probesRun: 0, probesNotRun: remaining.length });
        return;
      }
      used += 1;
      const newRun = await launch(`new-restart-${used}` as RunName, options.newExportDir, (handle) =>
        runProbes(handle, remaining, handle.appRoot, probeRunOptions(fixedPaths, true)),
      );
      restartRuns.push(newRun);
      if (newRun.startResult.status !== 'ready') {
        const reason = newRun.startResult.status;
        markNotRun(remaining, `restart failed: ${reason}`);
        restarts.push({ endedDuring, outcome: 'restart-failed', number: used, cap: MAX_RESTARTS, probesRun: 0, probesNotRun: remaining.length, reason });
        return;
      }
      if (isAborted()) return;
      const ranCount = newRun.observations?.length ?? 0;
      // The same probes, from the same seed state, on a fresh reference app.
      const refRun = await launch(`reference-restart-${used}` as RunName, options.referenceExportDir, (handle) =>
        runProbes(handle, remaining.slice(0, ranCount), handle.appRoot, probeRunOptions(fixedPaths, false)),
      );
      restartRuns.push(refRun);
      if (refRun.startResult.status !== 'ready') {
        const reason = refRun.startResult.status;
        markNotRun(remaining, `reference restart failed: ${reason}`);
        restarts.push({ endedDuring, outcome: 'reference-restart-failed', number: used, cap: MAX_RESTARTS, probesRun: 0, probesNotRun: remaining.length, reason });
        return;
      }
      restartSegments.push({ reference: dataOf(refRun), next: dataOf(newRun) });
      restarts.push({ endedDuring, outcome: 'restarted', number: used, cap: MAX_RESTARTS, probesRun: ranCount, probesNotRun: 0 });
      segment = newRun;
      from = next;
    }
  };

  const execute = async (name: RunName, exportDir: string): Promise<RunOutcome | null> => {
    if (name !== 'reference-a' && referenceFailed) return null;
    let fixedPaths: Record<string, string> | undefined;
    let outcome: RunOutcome;
    try {
      outcome = await launch(name, exportDir, async (handle) => {
        if (name !== 'reference-a') {
          const paths = await pathsFromA;
          if (paths !== null) fixedPaths = paths;
        }
        if (name !== 'reference-a' && fixedPaths === undefined) return undefined;
        const ran = await runProbes(handle, probes, handle.appRoot, probeRunOptions(fixedPaths, name === 'new'));
        if (name === 'reference-a') {
          const paths: Record<string, string> = {};
          for (const o of ran.observations) if (o.path !== undefined) paths[o.probeId] = o.path;
          resolvePaths(paths);
        }
        return ran;
      });
    } finally {
      if (name === 'reference-a') resolvePaths(null); // no-op if already resolved
    }
    if (outcome.startResult.status !== 'ready' && name !== 'new') referenceFailed = true;
    if (name === 'new' && outcome.crashedAt !== undefined && fixedPaths !== undefined) await restartLoop(outcome, fixedPaths);
    return outcome;
  };

  const outcomes = (
    await pool(
      [
        () => execute('reference-a', options.referenceExportDir),
        () => execute('reference-b', options.referenceExportDir),
        () => execute('new', options.newExportDir),
      ],
      concurrency,
    )
  ).filter((outcome): outcome is RunOutcome => outcome !== null);
  if (options.signal?.aborted === true) throw new Error('interrupted');

  const get = (name: RunName): RunOutcome | undefined => outcomes.find((outcome) => outcome.name === name);
  const refA = get('reference-a');
  const refB = get('reference-b');
  const created = get('new');

  // 4. start outcomes
  for (const [subject, outcome] of [['reference', refA], ['reference', refB]] as const) {
    if (outcome !== undefined && outcome.start.status !== 'ready') {
      return finish('could-not-verify', { reason: describeStart(subject, outcome.start), outcomes });
    }
  }
  if (created === undefined || refA === undefined || refB === undefined) {
    return finish('could-not-verify', { reason: 'a run was skipped', outcomes });
  }
  if (created.start.status !== 'ready') {
    if (created.start.status === 'could-not-verify') {
      return finish('could-not-verify', { reason: describeStart('new version', created.start), outcomes });
    }
    const summary = 'the app no longer starts';
    const finding: Finding = {
      kind: 'new-version-fails-to-start',
      evidenceLevel: 'differential probe',
      label: 'suspected',
      summary,
      evidence: {
        status: created.start.status,
        ...(created.start.reason === undefined ? {} : { reason: created.start.reason }),
        ...(created.start.exitCode === undefined ? {} : { exitCode: created.start.exitCode }),
        ...(created.start.signal === undefined ? {} : { signal: created.start.signal }),
        logTail: created.start.logTail ?? '',
        ...startErrorLine(created.start.logTail),
        referenceStarted: true,
      },
    };
    return finish('new-version-fails-to-start', {
      reason: describeStart('new version', created.start),
      outcomes,
      findings: [finding],
    });
  }

  // 5. compare
  const compared = compareRun(dataOf(refA), dataOf(refB), dataOf(created), { origins, probes, notRun, restarts: restartSegments });
  const results: Report['results'] = compared.results.map((result) => ({
    probeId: result.probeId,
    probe: probeById.get(result.probeId) as Probe,
    verdict: result.verdict,
    details: result.details,
  }));
  const findings: Finding[] = results
    .filter((result) => result.verdict === 'new-failure')
    .map((result) => ({
      kind: 'new-failure' as const,
      evidenceLevel: 'differential probe' as const,
      label: 'suspected' as const,
      summary: result.details.evidence ?? `${describeProbe(result.probe)} fails in the new version`,
      probeId: result.probeId,
      probe: result.probe,
      evidence: { ...result.details },
    }));
  return finish('compared', { outcomes, results, noise: compared.noise, findings: [...(options.checkFindings ?? []), ...findings] });
}
