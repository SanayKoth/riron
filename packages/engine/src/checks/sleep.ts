import type { Attempt, CheckResult } from './types.js';

/** What a sleeping machine did to a run (Revision 3, B). The machine slept when `suspendedMs` is above 0. */
export const slept = (run: { suspendedMs?: number } | undefined): boolean => (run?.suspendedMs ?? 0) > 0;

/** The check ran to its end and exited 0. A passing run is trusted even when the machine slept. */
export const passedRun = (result: CheckResult): boolean => result.endReason === 'exited' && result.exitCode === 0;

/** `412 s`: whole seconds of a suspended time. */
export const sleptSeconds = (ms: number): string => `${Math.round(ms / 1000)} s`;

/**
 * Whether a reference run that did not pass is run once more before it is trusted: it exited with a
 * failing code (the existing reference retry), or it failed or timed out while the machine slept.
 */
export function needsReferenceRetry(result: CheckResult): boolean {
  if (passedRun(result)) return false;
  return result.endReason === 'exited' || slept(result);
}

export type ReferenceDecision =
  /** `result` is what is trusted and cached. */
  | { kind: 'result'; result: CheckResult; passedOnRetry: boolean }
  /** Every failing attempt slept: nothing is cached and the check is `could-not-verify`. */
  | { kind: 'unverified'; reason: string };

export const REFERENCE_SLEPT_REASON = 'the machine slept during both reference runs';

/**
 * Decides what a reference check's two runs (the first and the retry in the same copy) amount to.
 * A passing retry is trusted. Otherwise the evidence is a failing run that did not sleep (the first
 * if it did not sleep, else the retry); when both slept there is none.
 */
export function decideReference(first: CheckResult, retry: CheckResult): ReferenceDecision {
  if (passedRun(retry)) return { kind: 'result', result: retry, passedOnRetry: true };
  const evidence = [first, retry].find((run) => !slept(run));
  if (evidence === undefined) return { kind: 'unverified', reason: REFERENCE_SLEPT_REASON };
  return { kind: 'result', result: evidence, passedOnRetry: false };
}

export function attemptOf(purpose: Attempt['purpose'], result: CheckResult): Attempt {
  const failedTests = result.tests?.filter((test) => test.status === 'failed').map((test) => test.key);
  return {
    purpose,
    exitCode: result.exitCode,
    endReason: result.endReason,
    durationMs: result.durationMs,
    ...(result.suspendedMs === undefined ? {} : { suspendedMs: result.suspendedMs }),
    ...(failedTests === undefined ? {} : { failedTests: failedTests.slice(0, 20) }),
  };
}
