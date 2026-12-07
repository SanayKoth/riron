import { basename } from 'node:path';
import type { ChecksSection } from '../checks/types.js';
import { startApp } from '../run/harness.js';
import type { AppHandle, StartResult } from '../run/harness.js';
import type { Recipe } from '../run/recipe.js';
import { compareDependencies } from '../run/workspace.js';
import { projectFolderName } from '../watch/index.js';
import { VERDICTS, compareRun } from './compare.js';
import type { ProbeNoise, Verdict } from './compare.js';
import { discoverTargets, readPackageBins, unionTargets } from './discover.js';
import type { FoundIn, Targets } from './discover.js';
import { ProbeValidationError, describeProbe, validateProbe } from './format.js';
import type { Probe } from './format.js';
import { generateProbes } from './generate.js';
import { writeInspection } from './report.js';
import type { Finding, Report, ReportStatus, RunName, RunObservations, RunStart, RunTiming, WrittenReport } from './report.js';
import { firstErrorLine, runIdentity, runProbes } from './run.js';
import type { Binding, Observation, RunIdentity } from './run.js';

export const DEPENDENCIES_CHANGED_REASON = 'dependencies changed; installs are not run yet';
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
}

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
    const outcomes = parts.outcomes ?? [];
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

  const execute = async (name: RunName, exportDir: string): Promise<RunOutcome | null> => {
    if (name !== 'reference-a' && referenceFailed) return null;
    const began = performance.now();
    let handle: AppHandle | undefined;
    let probeMs = 0;
    let stopMs = 0;
    let observations: Observation[] | undefined;
    let bindings: Binding[] | undefined;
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
        let fixedPaths: Record<string, string> | undefined;
        if (name !== 'reference-a') {
          const paths = await pathsFromA;
          if (paths !== null) fixedPaths = paths;
        }
        if (name === 'reference-a' || fixedPaths !== undefined) {
          const probeStart = performance.now();
          const ran = await runProbes(handle, probes, handle.appRoot, {
            recipe: options.recipe,
            ...(options.baseEnv === undefined ? {} : { baseEnv: options.baseEnv }),
            ...(fixedPaths === undefined ? {} : { fixedPaths }),
            ...(options.signal === undefined ? {} : { signal: options.signal }),
          });
          probeMs = performance.now() - probeStart;
          observations = ran.observations;
          bindings = ran.bindings;
          if (name === 'reference-a') {
            const paths: Record<string, string> = {};
            for (const o of ran.observations) if (o.path !== undefined) paths[o.probeId] = o.path;
            resolvePaths(paths);
          }
        }
      }
    } finally {
      if (name === 'reference-a') resolvePaths(null); // no-op if already resolved
      if (handle !== undefined) {
        const stopStart = performance.now();
        await handle.stop();
        stopMs = performance.now() - stopStart;
      }
    }
    const result = startResult as StartResult;
    const pid = handle?.pid ?? 0;
    if (result.status !== 'ready' && name !== 'new') referenceFailed = true;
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
      ...(observations === undefined ? {} : { observations }),
      ...(bindings === undefined ? {} : { bindings }),
      ...(identity === undefined ? {} : { identity }),
    };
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
  const dataOf = (outcome: RunOutcome) => ({
    run: outcome.identity as RunIdentity,
    observations: outcome.observations ?? [],
  });
  const compared = compareRun(dataOf(refA), dataOf(refB), dataOf(created), { origins, probes });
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
