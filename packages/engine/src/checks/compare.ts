import type { Finding } from '../probe/report.js';
import { newKeys } from './normalize.js';
import type { DetectedCheck } from './scripts.js';
import type {
  CheckId,
  CheckReportEntry,
  CheckResult,
  CheckSignal,
  CheckVerdict,
  ResultSummary,
  TestEntry,
} from './types.js';

export const MAX_ITEMS = 20;

/** The floor and the factor of the new version's adaptive time limit (Revision 2, A.3). */
export const ADAPTIVE_TIMEOUT_FLOOR_MS = 30_000;
export const ADAPTIVE_TIMEOUT_FACTOR = 5;

export interface TimeoutPolicy {
  floorMs?: number;
  factor?: number;
}

/**
 * The time limit for a check of the new version. With a reference result for that check it is
 * `max(floor, factor x the reference's duration)`, never above the configured limit; without one it
 * is the configured limit.
 */
export function adaptiveTimeoutMs(configuredMs: number, referenceMs: number | undefined, policy: TimeoutPolicy = {}): number {
  if (referenceMs === undefined) return configuredMs;
  const floor = policy.floorMs ?? ADAPTIVE_TIMEOUT_FLOOR_MS;
  const factor = policy.factor ?? ADAPTIVE_TIMEOUT_FACTOR;
  return Math.min(configuredMs, Math.max(floor, factor * referenceMs));
}

/** `30 s`, `0.5 s`, `1.5 s`: whole seconds without a decimal. */
export const secondsText = (ms: number): string => `${Number((ms / 1000).toFixed(1))} s`;

/** What happened when one version's check was looked up or run. */
export type SideOutcome =
  | { kind: 'result'; result: CheckResult; cached: boolean }
  /** The check could not be run at all (for example no node_modules, no runner installed). */
  | { kind: 'error'; message: string }
  /** Not looked at (for example the reference could not be verified, so the new version was not run). */
  | { kind: 'skipped' }
  /** The reference ran but its result cannot be trusted (the machine slept during every failing run); nothing was cached. */
  | { kind: 'unverified'; reason: string };

export interface CompareInput {
  id: CheckId;
  referenceScript?: DetectedCheck;
  nextScript?: DetectedCheck;
  reference: SideOutcome;
  next: SideOutcome;
  /** Files deleted by the change, for the removed-tests rule. */
  deleted: readonly string[];
  /** Time limit and memory limit that applied to the new version (§3a). */
  timeoutMs: number;
  memoryLimitMb: number;
}

function summaryOf(outcome: SideOutcome): ResultSummary | undefined {
  if (outcome.kind !== 'result') return undefined;
  const { result } = outcome;
  const attempts = result.attempts?.map((attempt) => ({
    purpose: attempt.purpose,
    durationMs: attempt.durationMs,
    ...(attempt.endReason === undefined ? {} : { endReason: attempt.endReason }),
    exitCode: attempt.exitCode,
    ...(attempt.suspendedMs === undefined ? {} : { suspendedMs: attempt.suspendedMs }),
  }));
  return {
    durationMs: result.durationMs,
    ...(result.timeoutMs === undefined ? {} : { timeoutMs: result.timeoutMs }),
    ...(attempts === undefined ? {} : { attempts }),
    peakRssMb: result.peakRssMb,
    endReason: result.endReason,
    exitCode: result.exitCode,
    cached: outcome.cached,
    ...(result.suspendedMs === undefined ? {} : { suspendedMs: result.suspendedMs }),
    ...(result.tests === undefined ? {} : { tests: result.tests.length }),
    ...(result.diagnostics === undefined ? {} : { diagnostics: result.diagnostics.length }),
  };
}

const cut = (items: readonly string[]): string[] => items.slice(0, MAX_ITEMS);
const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;

/** The script-text signal (§3c): the new version still runs its own script. */
export function scriptSignal(id: CheckId, reference: DetectedCheck | undefined, next: DetectedCheck | undefined): CheckSignal | undefined {
  if (reference === undefined && next === undefined) return undefined;
  const before = reference?.scriptText;
  const after = next?.scriptText;
  if (before === after) return undefined;
  return {
    kind: `${id}-script-changed`,
    checkId: id,
    message: `${id} script changed: ${before === undefined ? '(none)' : JSON.stringify(before)} → ${after === undefined ? '(none)' : JSON.stringify(after)}`,
  };
}

/**
 * Removed and newly skipped tests (§3c), from the per-test results of both versions. A reference
 * test counts as removed only when (a) its test file ran in the new version and the test is absent
 * from that run, or (b) its file was deleted by the change. Test files that were not selected (or
 * were left out by the script) contribute nothing.
 */
export function testSignals(reference: CheckResult, next: CheckResult, deleted: readonly string[]): CheckSignal[] {
  const signals: CheckSignal[] = [];
  const before = reference.tests ?? [];
  const after = next.tests ?? [];
  const afterKeys = new Set(after.map((test) => test.key));
  const afterFiles = new Set(after.map((test) => test.file));
  const brokenFiles = new Set(after.filter((test) => test.fileFailure === true).map((test) => test.file));
  const deletedFiles = new Set(deleted);
  const removed = before.filter(
    (test) =>
      test.status === 'passed' &&
      !afterKeys.has(test.key) &&
      !brokenFiles.has(test.file) &&
      (afterFiles.has(test.file) || deletedFiles.has(test.file)),
  );
  if (removed.length > 0) {
    signals.push({ kind: 'removed-tests', checkId: 'test', message: `removed tests: ${removed.length}`, names: cut(removed.map((test) => test.key)) });
  }
  const beforeByKey = new Map(before.map((test) => [test.key, test]));
  const skipped = after.filter((test) => (test.status === 'skipped' || test.status === 'todo') && beforeByKey.get(test.key)?.status === 'passed');
  if (skipped.length > 0) {
    signals.push({ kind: 'newly-skipped', checkId: 'test', message: `newly skipped: ${skipped.length}`, names: cut(skipped.map((test) => test.key)) });
  }
  return signals;
}

interface Judgement {
  verdict: CheckVerdict;
  detail: string;
  newItems: string[];
  sameFailCount: number;
  notes: string[];
  /** For the flake guard: the failed tests that are new failures. */
  newFailedTests?: TestEntry[];
}

const exitedOk = (result: CheckResult): boolean => result.exitCode === 0;

function statusJudgement(reference: CheckResult, next: CheckResult, id: CheckId): Judgement {
  const base = { newItems: [] as string[], sameFailCount: 0, notes: [] as string[] };
  const refOk = exitedOk(reference);
  const nextOk = exitedOk(next);
  if (refOk && nextOk) return { verdict: 'same-pass', detail: '', ...base };
  if (refOk) return { verdict: 'new-failure', detail: `exit code ${next.exitCode ?? 'none'}`, ...base, newItems: [`exit code ${next.exitCode ?? 'none'}`] };
  if (nextOk) return { verdict: 'fixed', detail: `${id} now passes`, ...base };
  return { verdict: 'same-fail', detail: 'fails in both', ...base, sameFailCount: 1 };
}

/** The diagnostics of a result as a list, or null when its failure left no parseable diagnostics. */
function diagnosticList(result: CheckResult): string[] | null {
  if (result.mode === 'diagnostics') return result.diagnostics ?? [];
  return exitedOk(result) ? [] : null;
}

function diagnosticsJudgement(reference: CheckResult, next: CheckResult, id: CheckId): Judgement | null {
  const before = diagnosticList(reference);
  const after = diagnosticList(next);
  if (before === null || after === null) return null;
  const fresh = newKeys(before, after);
  const base = { notes: [] as string[] };
  if (fresh.length > 0) {
    return { verdict: 'new-failure', detail: plural(fresh.length, 'new error'), newItems: cut(fresh), sameFailCount: after.length - fresh.length, ...base };
  }
  if (after.length > 0) return { verdict: 'same-fail', detail: `${plural(after.length, 'existing error')}`, newItems: [], sameFailCount: after.length, ...base };
  if (before.length > 0 || !exitedOk(reference)) return { verdict: 'fixed', detail: `${id} now passes`, newItems: [], sameFailCount: 0, ...base };
  return { verdict: 'same-pass', detail: '', newItems: [], sameFailCount: 0, ...base };
}

function testsJudgement(reference: CheckResult, next: CheckResult): Judgement {
  const before = new Map((reference.tests ?? []).map((test) => [test.key, test]));
  const newFailed: TestEntry[] = [];
  const notes: string[] = [];
  let sameFail = 0;
  let fixed = 0;
  for (const test of next.tests ?? []) {
    const prior = before.get(test.key);
    if (test.status === 'failed') {
      if (prior === undefined && test.missingSnapshot === true) {
        notes.push(`new test needs a snapshot: ${test.name}`);
      } else if (prior === undefined || prior.status === 'passed') {
        newFailed.push(test);
      } else {
        sameFail += 1; // it was failing, skipped or todo before: not a regression
      }
    } else if (test.status === 'passed' && prior?.status === 'failed') {
      fixed += 1;
    }
  }
  const total = (next.tests ?? []).length;
  const count = `${total} ${next.scope === 'related' ? 'related ' : ''}${total === 1 ? 'test' : 'tests'}`;
  if (newFailed.length > 0) {
    return {
      verdict: 'new-failure',
      detail: `${plural(newFailed.length, 'new failing test')}, ${count}`,
      newItems: cut(newFailed.map((test) => test.key)),
      sameFailCount: sameFail,
      notes,
      newFailedTests: newFailed,
    };
  }
  if (sameFail > 0) return { verdict: 'same-fail', detail: `${plural(sameFail, 'existing failure')}, ${count}`, newItems: [], sameFailCount: sameFail, notes };
  if (fixed > 0) return { verdict: 'fixed', detail: `${plural(fixed, 'test')} fixed, ${count}`, newItems: [], sameFailCount: 0, notes };
  return { verdict: 'same-pass', detail: count, newItems: [], sameFailCount: 0, notes };
}

/** Compares the two versions' results for one check (§3 and §3a). The flake guard is applied by the caller afterwards. */
export function judgeCheck(input: CompareInput): CheckReportEntry & { newFailedTests?: TestEntry[] } {
  const { id } = input;
  const signals: CheckSignal[] = [];
  const script = scriptSignal(id, input.referenceScript, input.nextScript);
  if (script !== undefined) signals.push(script);
  const entry = (
    verdict: CheckVerdict,
    detail: string,
    extra: Partial<CheckReportEntry & { newFailedTests?: TestEntry[] }> = {},
  ): CheckReportEntry & { newFailedTests?: TestEntry[] } => ({
    id,
    verdict,
    detail,
    ...(input.nextScript === undefined ? {} : { script: input.nextScript.scriptText }),
    ...(input.next.kind === 'result' && input.next.result.timeoutMs !== undefined ? { timeoutMs: input.next.result.timeoutMs } : {}),
    ...(summaryOf(input.reference) === undefined ? {} : { reference: summaryOf(input.reference) as ResultSummary }),
    ...(summaryOf(input.next) === undefined ? {} : { next: summaryOf(input.next) as ResultSummary }),
    newItems: [],
    sameFailCount: 0,
    notes: [],
    signals,
    ...extra,
  });
  const cannot = (reason: string): CheckReportEntry => entry('could-not-verify', reason, { reason });

  if (input.referenceScript === undefined && input.nextScript === undefined) return entry('absent', 'no script');
  if (input.referenceScript === undefined) return cannot(`the reference has no ${id} script`);
  if (input.nextScript === undefined) return cannot(`the new version has no ${id} script`);

  const { reference, next } = input;
  if (reference.kind === 'error') return cannot(`the reference ${id} could not be run: ${reference.message}`);
  if (reference.kind === 'skipped') return cannot(`the reference ${id} was not run`);
  if (reference.kind === 'unverified') return cannot(reference.reason);
  const ref = reference.result;
  if (ref.endReason !== 'exited') {
    const why = ref.endReason === 'killed-externally' ? `was killed from outside${ref.signal === null ? '' : ` (${ref.signal})`}` : ref.endReason === 'riron-timeout' ? 'timed out' : 'hit the memory limit';
    return cannot(`the reference ${id} ${why}`);
  }
  if (next.kind === 'error') return cannot(`the ${id} of the new version could not be run: ${next.message}`);
  if (next.kind === 'skipped') return cannot(`the ${id} of the new version was not run`);
  if (next.kind === 'unverified') return cannot(next.reason);
  const after = next.result;

  // §3a on the new version
  if (after.endReason === 'killed-externally') {
    return cannot(`the ${id} of the new version was killed from outside${after.signal === null ? '' : ` (${after.signal})`}`);
  }
  if (after.endReason === 'riron-timeout') {
    const limit = after.timeoutMs ?? input.timeoutMs;
    if (ref.durationMs < limit / 2) {
      const detail = `hang: killed at ${secondsText(limit)}; reference ${secondsText(ref.durationMs)}`;
      return entry('new-failure', detail, { newItems: [detail], ...(after.firstErrorLine === undefined ? {} : { firstErrorLine: after.firstErrorLine }) });
    }
    return cannot(`the ${id} of the new version timed out at ${secondsText(limit)}, and the reference needed over half of that (${secondsText(ref.durationMs)})`);
  }
  if (after.endReason === 'riron-memory-limit') {
    if (ref.peakRssMb < input.memoryLimitMb / 2) {
      const detail = `${id} passed the ${input.memoryLimitMb} MB memory limit (the reference peaked at ${ref.peakRssMb} MB)`;
      return entry('new-failure', detail, { newItems: [detail], ...(after.firstErrorLine === undefined ? {} : { firstErrorLine: after.firstErrorLine }) });
    }
    return cannot(`the ${id} of the new version passed the ${input.memoryLimitMb} MB memory limit, and the reference peaked at ${ref.peakRssMb} MB`);
  }

  let judgement: Judgement | null = null;
  if (ref.mode === 'tests' && after.mode === 'tests') {
    judgement = testsJudgement(ref, after);
    signals.push(...testSignals(ref, after, input.deleted));
  } else if (id === 'typecheck' || id === 'build') {
    judgement = diagnosticsJudgement(ref, after, id);
  }
  judgement ??= statusJudgement(ref, after, id);

  const reuse = id === 'test' && after.scope === 'related' ? { scope: 'related' as const, relatedTests: after.tests?.length ?? 0 } : { scope: after.scope };
  return entry(judgement.verdict, judgement.detail, {
    mode: after.mode,
    ...reuse,
    newItems: judgement.newItems,
    sameFailCount: judgement.sameFailCount,
    notes: [...judgement.notes, ...after.notes],
    ...(judgement.newFailedTests === undefined ? {} : { newFailedTests: judgement.newFailedTests }),
    ...(judgement.verdict === 'new-failure' && after.firstErrorLine !== undefined ? { firstErrorLine: after.firstErrorLine } : {}),
  });
}

/**
 * The flake guard (§3a): the failing tests of a `new-failure` of `test` were run once more in the
 * same run copy. If none of them fails again the verdict is `flaky` (no finding); otherwise only
 * the ones that fail again stay new failures. Both runs are recorded.
 */
export function applyFlakeGuard(
  entry: CheckReportEntry,
  failed: readonly TestEntry[],
  firstRun: CheckResult,
  again: CheckResult,
): CheckReportEntry {
  const afterByKey = new Map((again.tests ?? []).map((test) => [test.key, test]));
  const rerunEnded = again.endReason === 'exited';
  let stillFailing: string[];
  if (!rerunEnded) {
    // The re-run was killed (it hung, ran out of memory or was killed from outside): it says nothing, so the failures of the first run stand.
    stillFailing = failed.length > 0 ? failed.map((test) => test.key) : [`${entry.id} script`];
  } else if (again.mode === 'tests' && failed.length > 0) {
    stillFailing = failed.filter((test) => afterByKey.get(test.key)?.status !== 'passed').map((test) => test.key);
  } else {
    // No per-test results (a plain script): the whole script is the unit.
    stillFailing = exitedOk(again) ? [] : [`${entry.id} script`];
  }
  const flake = {
    failedFirst: cut(failed.length > 0 ? failed.map((test) => test.key) : [`${entry.id} script`]),
    failedAgain: cut(stillFailing),
    firstRunMs: firstRun.durationMs,
    rerunMs: again.durationMs,
    rerunEndReason: again.endReason,
    ...(again.timeoutMs === undefined ? {} : { rerunTimeoutMs: again.timeoutMs }),
    ...(firstRun.suspendedMs === undefined ? {} : { firstSuspendedMs: firstRun.suspendedMs }),
    ...(again.suspendedMs === undefined ? {} : { rerunSuspendedMs: again.suspendedMs }),
  };
  const firstCount = Math.max(failed.length, 1);
  if (stillFailing.length === 0) {
    return {
      ...entry,
      verdict: 'flaky',
      detail: `${plural(firstCount, failed.length > 0 ? 'test' : 'run')} failed once and passed on re-run; no finding`,
      newItems: [],
      flake,
    };
  }
  const passedOnRerun = failed.length > 0 ? failed.length - stillFailing.length : 0;
  return {
    ...entry,
    notes: rerunEnded ? entry.notes : [...entry.notes, `the flake-guard re-run did not finish (${again.endReason === 'riron-timeout' ? `it hung: killed at ${secondsText(again.timeoutMs ?? 0)}` : again.endReason}), so the failures of the first run stand`],
    detail: failed.length > 0 ? `${plural(stillFailing.length, 'new failing test')}${passedOnRerun > 0 ? ` (${passedOnRerun} more passed on re-run)` : ''}` : entry.detail,
    newItems: failed.length > 0 ? cut(stillFailing) : entry.newItems,
    flake,
  };
}

/** The entry as `could-not-verify` with this reason: no new items, so it is not a finding. */
export function asCouldNotVerify<T extends CheckReportEntry>(entry: T, reason: string): T {
  const { flake: _flake, newFailedTests: _failed, ...rest } = entry as T & { newFailedTests?: TestEntry[] };
  return { ...rest, verdict: 'could-not-verify', detail: reason, reason, newItems: [], sameFailCount: 0 } as unknown as T;
}

/**
 * One suspected finding per group of new failures. When `build` and `typecheck` report the same
 * new TypeScript diagnostics they are one finding that lists both checks.
 */
export function buildFindings(entries: readonly CheckReportEntry[]): Finding[] {
  const failing = entries.filter((entry) => entry.verdict === 'new-failure');
  const groups: CheckReportEntry[][] = [];
  const merged = new Set<CheckId>();
  const build = failing.find((entry) => entry.id === 'build' && entry.mode === 'diagnostics');
  const typecheck = failing.find((entry) => entry.id === 'typecheck' && entry.mode === 'diagnostics');
  if (build !== undefined && typecheck !== undefined && build.newItems.some((item) => typecheck.newItems.includes(item))) {
    groups.push([typecheck, build]);
    merged.add('build');
    merged.add('typecheck');
  }
  for (const entry of failing) if (!merged.has(entry.id)) groups.push([entry]);

  return groups.map((group) => {
    const items = [...new Set(group.flatMap((entry) => entry.newItems))];
    const checks = group.map((entry) => entry.id);
    const first = group.find((entry) => entry.firstErrorLine !== undefined)?.firstErrorLine;
    const detail = group[0]?.detail ?? '';
    return {
      kind: 'check-regression' as const,
      evidenceLevel: 'fast check' as const,
      label: 'suspected' as const,
      summary: `${checks.join(' and ')} now fails${detail === '' ? '' : `: ${detail}`}`,
      evidence: {
        checks,
        items: cut(items),
        ...(first === undefined ? {} : { firstErrorLine: first }),
      },
    };
  });
}
