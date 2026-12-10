import { join } from 'node:path';
import type { Finding } from '../probe/report.js';
import { DEFAULT_CHECK_TIMEOUTS_MS, DEFAULT_MEMORY_LIMIT_MB } from '../run/recipe.js';
import type { Recipe } from '../run/recipe.js';
import { compareDependencies, findNodeModulesDirs } from '../run/workspace.js';
import type { LeaseHeartbeat } from '../snapshot/export-retention.js';
import { CHECKS_DIR, acquireCacheLease, applyCacheRetention, cleanupCacheLeftovers, dependencyHashOf, fingerprintOf, readCached, releaseCacheLease, toolVersion, writeCached } from './cache.js';
import type { AcquireCacheOptions, CacheLease, CacheRetentionOptions, Fingerprint } from './cache.js';
import type { ChangedFiles } from './changed.js';
import { adaptiveTimeoutMs, applyFlakeGuard, asCouldNotVerify, buildFindings, judgeCheck } from './compare.js';
import type { SideOutcome, TimeoutPolicy } from './compare.js';
import { CheckSetupError, fullDisplayArgv, openCopy } from './execute.js';
import type { CheckCopy, RunKind, SideContext } from './execute.js';
import { verifyInstall } from './install.js';
import { detectChecks } from './scripts.js';
import { attemptOf, decideReference, needsReferenceRetry, passedRun, slept, sleptSeconds } from './sleep.js';
import type { DetectedCheck, ProjectChecks } from './scripts.js';
import { CHECKS_VERSION, CHECK_IDS } from './types.js';
import type { Attempt, CheckId, CheckReportEntry, CheckResult, ChecksSection, DependencyRecord, FingerprintInput, TestEntry } from './types.js';

/** The project's own lockfile or package.json differs from the new version's: its node_modules cannot be tied to the new version. */
export const DEPENDENCIES_CHANGED_REASON = "dependencies changed, and the project's lockfile or package.json differs from the new version's, so its node_modules cannot be matched to it";
/** A dependency-change turn: the reference cannot be run with the new dependencies, so its result must come from the cache. */
export const REFERENCE_NOT_CACHED_REASON = "dependencies changed and the reference's result for this check is not cached; Riron cannot run the reference with the new dependencies";
export const REFERENCE_NEVER_CHECKED_NOTE = 'no cached reference result: the reference was never checked with its own dependencies';
export const REVERIFY_NEEDS_REFERENCE_REASON = 'dependencies changed, so the reference cannot be re-run to re-verify its cached failure (the re-verification rule would run the reference)';
const MAX_LISTED_FILES = 50;
/** Above this many changed files related-test selection is not worth it: the whole suite runs. */
const MAX_RELATED_FILES = 200;

export interface RunChecksOptions {
  home: string;
  projectRoot: string;
  /** The project's cache folder. Default `<home>/checks/<project>` (the caller passes it). */
  cacheDir: string;
  referenceExportDir: string;
  newExportDir: string;
  referenceTreeId: string;
  newTreeId: string;
  changed: ChangedFiles;
  /** Only `checks` (time limits) and `memoryLimitMb` are used. */
  recipe?: Pick<Recipe, 'checks' | 'memoryLimitMb'>;
  baseEnv?: NodeJS.ProcessEnv;
  /** Reference and new version run in parallel when above 1. Default 1. */
  concurrency?: number;
  signal?: AbortSignal;
  /** `performance.now()` at the start of the whole job, so the latency covers the snapshot and exports. */
  startedAt?: number;
  /** Keeps the cache leases live for a long inspection. */
  heartbeat?: LeaseHeartbeat;
  lease?: AcquireCacheOptions;
  retention?: CacheRetentionOptions;
  /** Test hooks: the floor and the factor of the new version's adaptive time limit (default 30 s and 5), and the clock behind every run's time limit. */
  timeoutPolicy?: TimeoutPolicy;
  clock?: { now?: () => number; tickMs?: number; suspendGapMs?: number };
  /** Test hook: the clock and the limits of the install verification. */
  install?: { now?: () => number; maxEntries?: number; maxMs?: number };
  /** Test hook: called after the reference side finished and before the new version runs. */
  hooks?: { afterReference?: () => Promise<void> };
}

export interface ChecksOutcome {
  section: ChecksSection;
  findings: Finding[];
}

const isTestFile = (path: string): boolean => /(?:\.|\/)(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)__tests__\//.test(path);
const isCodeFile = (path: string): boolean => /\.[cm]?[jt]sx?$/.test(path);
/** Files that change how every test runs; related-test selection cannot see them. */
const GLOBAL_FILE = /^(?:package\.json|tsconfig[^/]*\.json|(?:vitest|jest|vite|babel)\.(?:config|workspace)\.[^/]+|\.babelrc[^/]*)$/;

/** Which tests to run on the new version: those related to the changed files, or the whole suite when selection cannot be trusted. */
export function selectTestRun(changed: ChangedFiles): { kind: 'related'; files: string[] } | { kind: 'full'; reason: string } {
  const files = [...changed.added, ...changed.modified];
  if (changed.deleted.some((path) => isCodeFile(path) && !isTestFile(path))) {
    return { kind: 'full', reason: 'a source file was deleted, and the tests that import it cannot be found' };
  }
  if (files.some((path) => GLOBAL_FILE.test(path))) return { kind: 'full', reason: 'a configuration file changed' };
  if (files.length > MAX_RELATED_FILES) return { kind: 'full', reason: `more than ${MAX_RELATED_FILES} files changed` };
  return { kind: 'related', files };
}

function emptyRelatedResult(check: DetectedCheck, argv: readonly string[]): CheckResult {
  return {
    checkId: check.id,
    scriptName: check.scriptName,
    scriptText: check.scriptText,
    argv: [...argv],
    mode: 'tests',
    scope: 'related',
    endReason: 'exited',
    exitCode: 0,
    signal: null,
    durationMs: 0,
    peakRssMb: 0,
    tests: [],
    outputTail: [],
    notes: ['no test file was added or modified, so no test was selected'],
  };
}

function describeSkipped(reason: string, changed: ChangedFiles, startedAt: number | undefined): ChecksSection {
  return {
    status: 'skipped',
    reason,
    checks: [],
    changed: changedSummary(changed),
    cache: { hits: 0, needed: 0, ratePercent: null },
    timing: { totalMs: 0, referenceMs: 0, nextMs: 0, ...(startedAt === undefined ? {} : { latencyMs: Math.round(performance.now() - startedAt) }) },
    warnings: [],
  };
}

const changedSummary = (changed: ChangedFiles): ChecksSection['changed'] => ({
  added: changed.added.length,
  modified: changed.modified.length,
  deleted: changed.deleted.length,
  files: [...changed.added, ...changed.modified, ...changed.deleted].slice(0, MAX_LISTED_FILES),
});

/** The section for a change that needs no checks. */
export const skippedSection = describeSkipped;

function timeoutsOf(recipe: RunChecksOptions['recipe']): Record<CheckId, number> {
  return { ...DEFAULT_CHECK_TIMEOUTS_MS, ...(recipe?.checks ?? {}) } as Record<CheckId, number>;
}

/**
 * Runs the project's own checks (build, typecheck, lint, test) on the reference and on the new
 * version, each in its own run copy, and compares them (Task 7).
 *
 * The reference side is served from the cache when it can be: results are kept per reference tree
 * and check, keyed by a fingerprint of everything that can change them. With a Vitest or Jest JSON
 * reporter the reference runs its whole suite once, and the new version runs only the tests
 * related to the changed files, compared by test name against that cache. Results of the new
 * version that are whole-script or full-suite results are cached too, for the day that tree is
 * the reference.
 */
export async function runChecks(options: RunChecksOptions): Promise<ChecksOutcome> {
  const began = performance.now();
  const detectedRef = detectChecks(options.referenceExportDir);
  const detectedNew = detectChecks(options.newExportDir);
  const timeouts = timeoutsOf(options.recipe);
  const memoryLimitMb = options.recipe?.memoryLimitMb ?? DEFAULT_MEMORY_LIMIT_MB;
  const warnings: string[] = [...detectedRef.warnings, ...detectedNew.warnings];
  const ids = CHECK_IDS.filter((id) => detectedRef.checks[id] !== undefined || detectedNew.checks[id] !== undefined);
  const deleted = options.changed.deleted;

  const baseSection = (status: ChecksSection['status'], entries: CheckReportEntry[], extra: Partial<ChecksSection> = {}): ChecksSection => ({
    status,
    checks: entries,
    changed: changedSummary(options.changed),
    cache: { hits: 0, needed: 0, ratePercent: null },
    timing: { totalMs: Math.round(performance.now() - began), referenceMs: 0, nextMs: 0, ...(options.startedAt === undefined ? {} : { latencyMs: Math.round(performance.now() - options.startedAt) }) },
    warnings,
    ...extra,
  });
  const entryFor = (id: CheckId): CheckReportEntry => {
    const entry = judgeCheck({
      id,
      ...(detectedRef.checks[id] === undefined ? {} : { referenceScript: detectedRef.checks[id] }),
      ...(detectedNew.checks[id] === undefined ? {} : { nextScript: detectedNew.checks[id] }),
      reference: { kind: 'skipped' },
      next: { kind: 'skipped' },
      deleted,
      timeoutMs: timeouts[id],
      memoryLimitMb,
    });
    return entry;
  };
  const absentEntries = (): CheckReportEntry[] => CHECK_IDS.filter((id) => !ids.includes(id)).map(entryFor);
  const withReason = (id: CheckId, reason: string): CheckReportEntry => {
    const base = entryFor(id);
    if (base.verdict === 'absent') return base;
    return { ...base, verdict: 'could-not-verify', detail: reason, reason };
  };
  const ordered = (entries: CheckReportEntry[]): CheckReportEntry[] => CHECK_IDS.map((id) => entries.find((entry) => entry.id === id) as CheckReportEntry);

  if (ids.length === 0) {
    return { section: baseSection('ran', ordered(absentEntries())), findings: [] };
  }

  const referenceDiffers = compareDependencies(options.referenceExportDir, options.newExportDir);
  const projectDiffers = compareDependencies(options.newExportDir, options.projectRoot);
  const changed = referenceDiffers.length > 0;
  let dependencies: DependencyRecord | undefined;
  if (changed || projectDiffers.length > 0) {
    warnings.push(...referenceDiffers, ...projectDiffers);
    const stop = (reason: string, record?: DependencyRecord) => ({
      section: baseSection('could-not-verify', ordered([...absentEntries(), ...ids.map((id) => withReason(id, reason))]), { reason, ...(record === undefined ? {} : { dependencies: record }) }),
      findings: [] as Finding[],
    });
    if (projectDiffers.length > 0) {
      return stop(DEPENDENCIES_CHANGED_REASON, changed ? { changed: true, verified: false, manager: detectedNew.packageManager, reason: DEPENDENCIES_CHANGED_REASON } : undefined);
    }
    // Only the reference differs: the project matches the new version. Its node_modules is the new version's only if the agent installed it.
    const verdict = verifyInstall({ projectRoot: options.projectRoot, newExportDir: options.newExportDir, manager: detectedNew.packageManager, lockfile: detectedNew.lockfile, ...options.install });
    dependencies = { changed: true, verified: verdict.verified, manager: verdict.manager, ...(verdict.reason === undefined ? {} : { reason: verdict.reason }), entries: verdict.entries, ms: verdict.ms };
    if (!verdict.verified) return stop(`dependencies changed, and ${verdict.reason ?? 'node_modules could not be verified'}`, dependencies);
  }

  if (!findNodeModulesDirs(options.projectRoot).includes('node_modules')) {
    const reason = `deps-missing: ${join(options.projectRoot, 'node_modules')} does not exist. Riron does not install dependencies; install them in the project first.`;
    return {
      section: baseSection('could-not-verify', ordered([...absentEntries(), ...ids.map((id) => withReason(id, reason))]), { reason, ...(dependencies === undefined ? {} : { dependencies }) }),
      findings: [],
    };
  }

  const concurrency = options.concurrency ?? 1;
  const leases: CacheLease[] = [];
  const kept: { copy?: CheckCopy } = {}; // the new version's run copy, kept for the flake guard
  try {
    await cleanupCacheLeftovers(options.cacheDir).catch(() => undefined);
    for (const treeId of new Set([options.referenceTreeId, options.newTreeId])) {
      const lease = await acquireCacheLease(options.cacheDir, treeId, options.lease);
      leases.push(lease);
      options.heartbeat?.add(lease.leasePath);
    }

    const toolsDir = join(options.home, CHECKS_DIR, '.tools');
    const pathEnv = (options.baseEnv ?? process.env).PATH;
    const nodeVersion = await toolVersion('node', pathEnv, toolsDir);
    const sameTree = options.referenceTreeId === options.newTreeId;

    const sideContext = (exportDir: string, detected: ProjectChecks): SideContext => ({
      home: options.home,
      projectRoot: options.projectRoot,
      exportDir,
      detected,
      ...(options.baseEnv === undefined ? {} : { baseEnv: options.baseEnv }),
      memoryLimitMb,
      timeouts,
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    const refOutcomes = new Map<CheckId, SideOutcome>();
    const refSide = sideContext(options.referenceExportDir, detectedRef);
    // The new version's limit follows the reference's duration for the same check when it is known (after the reference side ran; with --concurrency above 1 it may not be yet).
    const newSide: SideContext = {
      ...sideContext(options.newExportDir, detectedNew),
      timeoutFor: (id) => {
        const reference = refOutcomes.get(id);
        const referenceMs = reference?.kind === 'result' && reference.result.endReason === 'exited' ? reference.result.durationMs : undefined;
        return adaptiveTimeoutMs(timeouts[id], referenceMs, options.timeoutPolicy);
      },
    };
    const newOutcomes = new Map<CheckId, SideOutcome>();
    let referenceMs = 0;
    let nextMs = 0;
    let hits = 0;
    const testRun = selectTestRun(options.changed);
    if (testRun.kind === 'full') warnings.push(`the whole test suite runs on the new version: ${testRun.reason}`);

    /**
     * Runs one version's checks in ONE run copy, in the fixed order build, typecheck, lint, test
     * (an absent script is skipped; a failing check does not stop the later ones). A result is taken
     * from the cache when it can be, but a check that comes before one that has to run is run too,
     * because its output (build results, generated code) is what the later check needs: it is then
     * not counted as a cache hit. Returns the copy when `keepCopy` (the flake guard re-runs in it).
     */
    const runVersion = async (
      side: SideContext,
      treeId: string,
      kindOf: (check: DetectedCheck) => RunKind | 'empty',
      useCache: (check: DetectedCheck) => boolean,
      storeOnlyPassing: boolean,
      keepCopy: boolean,
      /** A failing result is run once more in the same copy before it is trusted (for the reference, whose result is cached). */
      retryFailure: boolean,
      /** Dependency-change turn: `cacheOnly` reads the cache and never runs; `skip` leaves checks unrun (they come after the last one that is compared). */
      extra: { cacheOnly?: boolean; skip?: ReadonlySet<CheckId> } = {},
    ): Promise<{ outcomes: Map<CheckId, SideOutcome>; ranMs: number; copy?: CheckCopy; hits: number; inputs: Map<CheckId, FingerprintInput> }> => {
      const outcomes = new Map<CheckId, SideOutcome>();
      const present = CHECK_IDS.filter((id) => side.detected.checks[id] !== undefined);
      const inputs = new Map<CheckId, FingerprintInput>();
      const cached = new Map<CheckId, CheckResult>();
      for (const [index, id] of present.entries()) {
        const check = side.detected.checks[id] as DetectedCheck;
        inputs.set(id, {
          checkId: id,
          argv: fullDisplayArgv(side.detected, check),
          scriptText: check.scriptText,
          packageManager: side.detected.packageManager,
          packageManagerVersion: await toolVersion(side.detected.packageManager, pathEnv, toolsDir),
          nodeVersion,
          dependencyHash: dependencyHashOf(side.exportDir),
          checksVersion: CHECKS_VERSION,
          order: present.slice(0, index + 1),
        });
        if (useCache(check) && kindOf(check) !== 'empty') {
          const hit = await readCached(options.cacheDir, treeId, id, fingerprintOf(inputs.get(id) as FingerprintInput));
          if (hit !== null) cached.set(id, hit);
        }
      }
      if (extra.cacheOnly === true) {
        for (const id of present) {
          const hit = cached.get(id);
          outcomes.set(id, hit === undefined ? { kind: 'unverified', reason: REFERENCE_NOT_CACHED_REASON } : { kind: 'result', result: hit, cached: true });
        }
        return { outcomes, ranMs: 0, hits: cached.size, inputs };
      }
      // The last check that has to run decides how much of the sequence runs.
      let last = -1;
      for (const [index, id] of present.entries()) {
        const check = side.detected.checks[id] as DetectedCheck;
        if (!cached.has(id) && kindOf(check) !== 'empty' && extra.skip?.has(id) !== true) last = index;
      }
      let copy: CheckCopy | undefined;
      let copyError: string | undefined;
      let ranMs = 0;
      let served = 0;
      try {
        for (const [index, id] of present.entries()) {
          const check = side.detected.checks[id] as DetectedCheck;
          const kind = kindOf(check);
          if (extra.skip?.has(id) === true) {
            outcomes.set(id, { kind: 'skipped' });
            continue;
          }
          if (kind === 'empty') {
            outcomes.set(id, { kind: 'result', result: emptyRelatedResult(check, fullDisplayArgv(side.detected, check)), cached: false });
            continue;
          }
          const hit = cached.get(id);
          if (hit !== undefined && index > last) {
            outcomes.set(id, { kind: 'result', result: hit, cached: true });
            served += 1;
            continue;
          }
          if (copyError !== undefined) {
            outcomes.set(id, { kind: 'error', message: copyError });
            continue;
          }
          try {
            copy ??= await openCopy(side);
            let result = await copy.run(check, kind);
            ranMs += result.durationMs;
            if (retryFailure && needsReferenceRetry(result)) {
              // A reference that failed once is not believed until it fails again: a flake would otherwise be cached as an "existing failure".
              // A failing or timed-out run during which the machine slept is never evidence: it is retried too.
              const first = result;
              const again = await copy.run(check, kind);
              ranMs += again.durationMs;
              const attempts: Attempt[] = [attemptOf('first', first), attemptOf('retry', again)];
              const decision = decideReference(first, again);
              if (decision.kind === 'unverified') {
                outcomes.set(id, { kind: 'unverified', reason: decision.reason }); // nothing is cached
                continue;
              }
              const sleptNotes = [first, again].filter(slept).map((run) => `the machine slept ${sleptSeconds(run.suspendedMs ?? 0)} during the ${run === first ? 'first' : 'second'} reference run`);
              result = { ...decision.result, attempts };
              result.notes = [
                ...result.notes,
                ...(decision.passedOnRetry ? ['the reference check failed once and passed on re-run'] : []),
                ...sleptNotes,
              ]; // failed twice: an existing failure; both runs are recorded
            }
            outcomes.set(id, { kind: 'result', result, cached: false });
            if (useCache(check) && (!storeOnlyPassing || result.exitCode === 0)) {
              await writeCached(options.cacheDir, treeId, inputs.get(id) as FingerprintInput, result).catch((error: unknown) => {
                warnings.push(`could not store the ${id} result in the cache: ${(error as Error).message}`);
              });
            }
          } catch (error) {
            if (!(error instanceof CheckSetupError)) throw error;
            if (copy === undefined) copyError = error.message; // no copy: no check of this version can run
            outcomes.set(id, { kind: 'error', message: error.message });
          }
        }
      } catch (error) {
        await copy?.dispose();
        throw error;
      }
      if (copy !== undefined && !keepCopy) {
        await copy.dispose();
        copy = undefined;
      }
      return { outcomes, ranMs, hits: served, inputs, ...(copy === undefined ? {} : { copy }) };
    };

    let referenceInputs = new Map<CheckId, FingerprintInput>();
    const referenceChain = async (): Promise<void> => {
      const done = await runVersion(refSide, options.referenceTreeId, (check) => (check.id === 'test' && detectedRef.testCommand !== null ? { kind: 'full' } : { kind: 'whole' }), () => true, false, false, true, { cacheOnly: changed });
      referenceMs += done.ranMs;
      referenceInputs = done.inputs;
      for (const [id, outcome] of done.outcomes) {
        if (detectedNew.checks[id] === undefined) continue; // not comparable
        refOutcomes.set(id, outcome);
        if (outcome.kind === 'result' && outcome.cached) hits += 1;
      }
    };
    const needed = CHECK_IDS.filter((id) => detectedRef.checks[id] !== undefined && detectedNew.checks[id] !== undefined).length;
    /** Which run of a check the new version gets: the project's script, the whole suite, or only the related tests. */
    const newKindOf = (check: DetectedCheck): RunKind | 'empty' => {
      if (check.id !== 'test' || detectedNew.testCommand === null) return { kind: 'whole' };
      if (testRun.kind === 'full') return { kind: 'full' };
      return testRun.files.length === 0 ? 'empty' : { kind: 'related', files: testRun.files };
    };
    const newChain = async (): Promise<void> => {
      if (sameTree) return; // the same code: the reference result stands for it
      // A dependency-change turn: the new version runs up to the last check whose reference result is cached (an earlier uncached check may feed it, but is not compared); later ones are not run.
      const present = CHECK_IDS.filter((id) => detectedNew.checks[id] !== undefined);
      const lastCompared = Math.max(-1, ...present.map((id, index) => (refOutcomes.get(id)?.kind === 'result' ? index : -1)));
      const skip = changed ? new Set(present.filter((_, index) => index > lastCompared)) : undefined;
      const done = await runVersion(
        newSide,
        options.newTreeId,
        newKindOf,
        // a related subset says nothing about the whole suite
        (check) => !(check.id === 'test' && detectedNew.testCommand !== null && testRun.kind === 'related'),
        true,
        true,
        false,
        skip === undefined ? {} : { skip },
      );
      nextMs += done.ranMs;
      if (done.copy !== undefined) kept.copy = done.copy;
      for (const [id, outcome] of done.outcomes) newOutcomes.set(id, outcome);
    };

    if (concurrency > 1 && !changed) {
      const settled = await Promise.allSettled([referenceChain(), newChain()]);
      for (const outcome of settled) if (outcome.status === 'rejected') throw outcome.reason;
    } else {
      await referenceChain();
      await options.hooks?.afterReference?.();
      await newChain();
    }
    if (sameTree) for (const [id, outcome] of refOutcomes) newOutcomes.set(id, outcome);

    /**
     * A reference result that is cached as failing, for a check that now comes out fixed in the new
     * version, may be a false failure that would hide regressions until the next commit. Re-runs the
     * one test (or, without per-test results, the whole check) on the reference, in a reference copy
     * that first runs the checks before it in the fixed order. If it passes now, the cache entry is
     * updated and the updated result is returned.
     */
    const unverified = (again: CheckResult, what: string): { updated: null; note: string; unverified: string } => ({
      updated: null,
      note: `re-verification of the cached reference failure of ${what} did not pass, and the machine slept ${sleptSeconds(again.suspendedMs ?? 0)} during it; the cache entry is left as it was`,
      unverified: `the machine slept during the re-verification of the cached reference failure of ${what}`,
    });
    /** Whether the re-verification rule applies to a cached reference failure, and for which tests. */
    const reverifyPlan = (id: CheckId, cached: CheckResult): { script: DetectedCheck; input: FingerprintInput; suspects: TestEntry[] } | null => {
      const script = detectedRef.checks[id];
      const input = referenceInputs.get(id);
      if (script === undefined || input === undefined || cached.exitCode === 0) return null;
      const next = newOutcomes.get(id);
      let suspects: TestEntry[] = [];
      if (cached.mode === 'tests' && next?.kind === 'result' && next.result.mode === 'tests') {
        const nowPassing = new Set((next.result.tests ?? []).filter((test) => test.status === 'passed').map((test) => test.key));
        suspects = (cached.tests ?? []).filter((test) => test.status === 'failed' && nowPassing.has(test.key));
        if (suspects.length === 0) return null;
      }
      return { script, input, suspects };
    };
    const reverifyReference = async (id: CheckId, cached: CheckResult): Promise<{ updated: CheckResult | null; note: string; unverified?: string } | null> => {
      const plan = reverifyPlan(id, cached);
      if (plan === null) return null;
      const { script, input, suspects } = plan;
      let copy: CheckCopy | undefined;
      try {
        copy = await openCopy(refSide);
        for (const before of CHECK_IDS.slice(0, CHECK_IDS.indexOf(id))) {
          const earlier = detectedRef.checks[before];
          if (earlier !== undefined) await copy.run(earlier, before === 'test' ? { kind: 'whole' } : { kind: 'whole' });
        }
        const names = suspects.map((test) => test.key).join(', ');
        const again =
          cached.mode === 'tests' && detectedRef.testCommand !== null
            ? await copy.rerunTests(script, suspects)
            : await copy.run(script, id === 'test' && detectedRef.testCommand !== null ? { kind: 'full' } : { kind: 'whole' });
        referenceMs += again.durationMs;
        const attempt: Attempt = attemptOf('reverify', again);
        const history = cached.attempts ?? [attemptOf('first', cached)];
        let updated: CheckResult;
        if (cached.mode === 'tests' && again.mode === 'tests') {
          const passedNow = new Set((again.tests ?? []).filter((test) => test.status === 'passed').map((test) => test.key));
          // a run that slept and did not pass every suspect says nothing about the ones that did not pass: the cache stays as it is
          if (slept(again) && suspects.some((test) => !passedNow.has(test.key))) return unverified(again, names);
          if (passedNow.size === 0) return { updated: null, note: `re-verified on the reference: ${names} still fails there` };
          const tests = (cached.tests ?? []).map((test) => (passedNow.has(test.key) && test.status === 'failed' ? { ...test, status: 'passed' as const, failure: undefined } : test));
          for (const test of tests) if (test.failure === undefined) delete test.failure;
          const stillFailing = tests.some((test) => test.status === 'failed');
          updated = { ...cached, tests, exitCode: stillFailing ? cached.exitCode : 0, attempts: [...history, attempt], notes: [...cached.notes, `re-verified: ${[...passedNow].join(', ')} passed on the reference; the cached failure was false`] };
        } else {
          if (!passedRun(again)) return slept(again) ? unverified(again, id) : { updated: null, note: `re-verified on the reference: ${id} still fails there` };
          updated = { ...again, attempts: [...history, attempt], notes: [...again.notes, `re-verified: ${id} passed on the reference; the cached failure was false`] };
        }
        await writeCached(options.cacheDir, options.referenceTreeId, input, updated).catch((error: unknown) => {
          warnings.push(`could not update the ${id} result in the cache: ${(error as Error).message}`);
        });
        return { updated, note: `the cached reference failure of ${cached.mode === 'tests' ? names : id} was false: it passes on the reference when re-run; the cache entry is updated and the verdict recomputed` };
      } catch (error) {
        if ((error as Error).message === 'interrupted') throw error;
        return { updated: null, note: `the cached reference failure could not be re-verified: ${(error as Error).message}` };
      } finally {
        await copy?.dispose();
      }
    };

    // compare, then re-verification of cached reference failures, then the flake guard
    const entries: CheckReportEntry[] = [...absentEntries()];
    const judgeAgain = (id: CheckId) =>
      judgeCheck({
        id,
        ...(detectedRef.checks[id] === undefined ? {} : { referenceScript: detectedRef.checks[id] }),
        ...(detectedNew.checks[id] === undefined ? {} : { nextScript: detectedNew.checks[id] }),
        reference: refOutcomes.get(id) ?? { kind: 'skipped' },
        next: newOutcomes.get(id) ?? { kind: 'skipped' },
        deleted,
        timeoutMs: timeouts[id],
        memoryLimitMb,
      });
    type Entry = CheckReportEntry & { newFailedTests?: TestEntry[] };
    /** The flake guard (§3a): the failing tests of a new `test` failure run once more in the new version's copy. */
    const flakeGuard = async (id: CheckId, entry: Entry): Promise<Entry> => {
      const nextScript = detectedNew.checks[id];
      const first = newOutcomes.get(id);
      if (id === 'test' && entry.verdict === 'new-failure' && kept.copy !== undefined && nextScript !== undefined && first?.kind === 'result' && first.result.endReason === 'exited') {
        try {
          const again = await kept.copy.rerunTests(nextScript, entry.newFailedTests ?? []);
          nextMs += again.durationMs;
          return applyFlakeGuard(entry, entry.newFailedTests ?? [], first.result, again);
        } catch (error) {
          if ((error as Error).message === 'interrupted') throw error;
          entry.notes.push(`the flake-guard re-run could not be made: ${(error as Error).message}`);
        }
      }
      return entry;
    };
    /**
     * Revision 3, B: a `new-failure` or `flaky` verdict that rests on a run during which the machine
     * slept is not trusted. The check is run once more in the same copy, with the same scope and the
     * same adaptive time limit. A re-run without sleep replaces the verdict (the flake guard applies to it
     * as usual). If the re-run slept too and still fails, the check is `could-not-verify`. Passing
     * verdicts, and failures that match the reference, are kept whether or not the machine slept.
     */
    const sleepRerun = async (id: CheckId, entry: Entry): Promise<Entry> => {
      const nextScript = detectedNew.checks[id];
      const first = newOutcomes.get(id);
      if (entry.verdict !== 'new-failure' && entry.verdict !== 'flaky') return entry;
      if (sameTree || kept.copy === undefined || nextScript === undefined || first?.kind !== 'result') return entry;
      const firstSlept = slept(first.result);
      const guardSlept = (entry.flake?.rerunSuspendedMs ?? 0) > 0;
      if (!firstSlept && !guardSlept) return entry;
      const kind = newKindOf(nextScript);
      if (kind === 'empty') return entry;
      const firstSuspendedMs = (first.result.suspendedMs ?? 0) + (entry.flake?.rerunSuspendedMs ?? 0);
      const during = firstSlept && guardSlept ? 'the first run and the flake-guard re-run' : firstSlept ? 'the first run' : 'the flake-guard re-run';
      let second: CheckResult;
      try {
        second = await kept.copy.run(nextScript, kind);
      } catch (error) {
        if ((error as Error).message === 'interrupted') throw error;
        entry.notes.push(`the machine slept during ${during}, and the re-run could not be made: ${(error as Error).message}`);
        return entry;
      }
      nextMs += second.durationMs;
      newOutcomes.set(id, { kind: 'result', result: { ...second, attempts: [attemptOf('first', first.result), attemptOf('sleep-rerun', second)] }, cached: false });
      const rerun = await flakeGuard(id, judgeAgain(id));
      const rerunSlept = slept(second) || (rerun.flake?.rerunSuspendedMs ?? 0) > 0;
      const rerunSuspendedMs = (second.suspendedMs ?? 0) + (rerun.flake?.rerunSuspendedMs ?? 0);
      const failing = rerun.verdict === 'new-failure' || rerun.verdict === 'flaky';
      const record = { slept: during, firstSuspendedMs, ...(rerunSuspendedMs > 0 ? { rerunSuspendedMs } : {}) };
      if (rerunSlept && failing) {
        const reason = 'the machine slept during both runs';
        const unverified = asCouldNotVerify(rerun, reason);
        unverified.sleepRerun = { ...record, replaced: false };
        unverified.notes.push(`the machine slept ${sleptSeconds(firstSuspendedMs)} during ${during} and ${sleptSeconds(rerunSuspendedMs)} during the re-run`);
        return unverified;
      }
      const note = `re-run: the machine slept ${sleptSeconds(firstSuspendedMs)} during ${during}`;
      return { ...rerun, detail: rerun.detail === '' ? note : `${rerun.detail}, ${note}`, sleepRerun: { ...record, replaced: true } };
    };
    for (const id of ids) {
      const nextScript = detectedNew.checks[id];
      let entry: Entry = judgeAgain(id);
      if (entry.verdict === 'fixed') {
        const outcome = refOutcomes.get(id);
        if (outcome?.kind === 'result' && outcome.cached && changed) {
          // the reference cannot be run with the new dependencies: where the rule would run it, the check is not verified
          if (reverifyPlan(id, outcome.result) !== null) {
            entry = asCouldNotVerify(entry, REVERIFY_NEEDS_REFERENCE_REASON);
            entry.notes.push(`the cached reference failure of ${id} may be a false failure, and the re-verification that would tell cannot run on a dependency-change turn`);
          }
        } else if (outcome?.kind === 'result' && outcome.cached) {
          const checked = await reverifyReference(id, outcome.result);
          if (checked !== null) {
            if (checked.updated !== null) {
              refOutcomes.set(id, { kind: 'result', result: checked.updated, cached: true });
              entry = judgeAgain(id);
            }
            if (checked.unverified !== undefined) entry = asCouldNotVerify(entry, checked.unverified);
            entry.notes.push(checked.note);
          }
        }
      }
      entry = await sleepRerun(id, await flakeGuard(id, entry));
      delete entry.newFailedTests;
      if (id === 'test' && detectedNew.testNote !== undefined) entry.notes.push(detectedNew.testNote);
      if (id === 'test' && testRun.kind === 'full' && detectedNew.testCommand !== null && entry.scope === 'full') {
        entry.notes.push(`the whole suite ran on the new version: ${testRun.reason}`);
      }
      entries.push(entry);
    }
    const sorted = ordered(entries);
    const findings = buildFindings(sorted);
    const compared = sorted.some((entry) => entry.reference !== undefined);
    if (changed && sorted.some((entry) => entry.reason === REFERENCE_NOT_CACHED_REASON)) warnings.push(REFERENCE_NEVER_CHECKED_NOTE);
    if (changed) warnings.push('dependencies changed: the reference was not run; its results come only from the cache');
    const section = baseSection(changed && !compared ? 'could-not-verify' : 'ran', sorted, {
      cache: { hits, needed, ratePercent: needed === 0 ? null : (hits / needed) * 100 },
      ...(changed && !compared ? { reason: REFERENCE_NOT_CACHED_REASON } : {}),
      ...(dependencies === undefined ? {} : { dependencies }),
    });
    section.timing.referenceMs = Math.round(referenceMs);
    section.timing.nextMs = Math.round(nextMs);
    return { section, findings };
  } finally {
    await kept.copy?.dispose().catch(() => undefined);
    try {
      const retention = await applyCacheRetention(options.cacheDir, { ...options.retention, protect: [...(options.retention?.protect ?? []), options.referenceTreeId] });
      warnings.push(...retention.warnings);
    } catch (error) {
      warnings.push(`check cache retention failed: ${(error as Error).message}`);
    }
    for (const lease of leases) await releaseCacheLease(lease);
  }
}
