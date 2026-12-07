import { describe, expect, it } from 'vitest';
import { asCouldNotVerify, judgeCheck } from '../../src/checks/compare.js';
import { formatChecks } from '../../src/checks/format.js';
import { REFERENCE_SLEPT_REASON, decideReference, needsReferenceRetry, passedRun } from '../../src/checks/sleep.js';
import type { DetectedCheck } from '../../src/checks/scripts.js';
import { result } from './helpers.js';

const script: DetectedCheck = { id: 'build', scriptName: 'build', scriptText: 'node build.js' } as DetectedCheck;
const failing = (extra = {}) => result('build', { exitCode: 1, ...extra });

describe('which reference runs are retried', () => {
  it('a failure that exited is retried, a pass is not, a timeout is retried only when the machine slept', () => {
    expect(needsReferenceRetry(result('build'))).toBe(false);
    expect(needsReferenceRetry(result('build', { suspendedMs: 120_000 }))).toBe(false); // a passing run is trusted even when the machine slept
    expect(needsReferenceRetry(failing())).toBe(true);
    expect(needsReferenceRetry(result('build', { endReason: 'riron-timeout', exitCode: null }))).toBe(false);
    expect(needsReferenceRetry(result('build', { endReason: 'riron-timeout', exitCode: null, suspendedMs: 120_000 }))).toBe(true);
    expect(passedRun(result('build', { suspendedMs: 5 }))).toBe(true);
  });
});

describe('what two reference runs amount to', () => {
  it('a passing retry is trusted, whether or not the first slept', () => {
    const retry = result('build');
    expect(decideReference(failing({ suspendedMs: 120_000 }), retry)).toEqual({ kind: 'result', result: retry, passedOnRetry: true });
    expect(decideReference(failing(), retry)).toMatchObject({ kind: 'result', passedOnRetry: true });
  });

  it('two failures without sleep: the first stands as before', () => {
    const first = failing({ durationMs: 1 });
    expect(decideReference(first, failing({ durationMs: 2 }))).toEqual({ kind: 'result', result: first, passedOnRetry: false });
  });

  it('a first failure that slept is not evidence: the retry is, when it did not sleep', () => {
    const retry = failing({ durationMs: 2 });
    expect(decideReference(failing({ suspendedMs: 120_000 }), retry)).toEqual({ kind: 'result', result: retry, passedOnRetry: false });
  });

  it('a retry that slept is not evidence: the first is, when it did not sleep', () => {
    const first = failing({ durationMs: 1 });
    expect(decideReference(first, failing({ suspendedMs: 120_000 }))).toEqual({ kind: 'result', result: first, passedOnRetry: false });
  });

  it('both failures slept: nothing to trust', () => {
    expect(decideReference(failing({ suspendedMs: 1 }), failing({ suspendedMs: 2 }))).toEqual({ kind: 'unverified', reason: REFERENCE_SLEPT_REASON });
  });
});

describe('an unverified reference and a could-not-verify entry', () => {
  it('judgeCheck reports an unverified reference as could-not-verify with its reason', () => {
    const entry = judgeCheck({ id: 'build', referenceScript: script, nextScript: script, reference: { kind: 'unverified', reason: REFERENCE_SLEPT_REASON }, next: { kind: 'result', result: result('build'), cached: false }, deleted: [], timeoutMs: 60_000, memoryLimitMb: 2048 });
    expect(entry).toMatchObject({ verdict: 'could-not-verify', reason: 'the machine slept during both reference runs', newItems: [] });
  });

  it('asCouldNotVerify clears the items that would make a finding', () => {
    const entry = judgeCheck({ id: 'build', referenceScript: script, nextScript: script, reference: { kind: 'result', result: result('build'), cached: false }, next: { kind: 'result', result: failing(), cached: false }, deleted: [], timeoutMs: 60_000, memoryLimitMb: 2048 });
    expect(entry.verdict).toBe('new-failure');
    const cleared = asCouldNotVerify(entry, 'the machine slept during both runs');
    expect(cleared).toMatchObject({ verdict: 'could-not-verify', reason: 'the machine slept during both runs', detail: 'the machine slept during both runs', newItems: [] });
  });
});

describe('the CLI text', () => {
  it('shows the time the machine slept for a run and for each attempt', () => {
    const entry = judgeCheck({
      id: 'build',
      referenceScript: script,
      nextScript: script,
      reference: { kind: 'result', result: result('build'), cached: false },
      next: { kind: 'result', result: result('build', { suspendedMs: 412_000, attempts: [{ purpose: 'first', exitCode: 1, durationMs: 1000, suspendedMs: 412_000 }, { purpose: 'sleep-rerun', exitCode: 0, durationMs: 900 }] }), cached: false },
      deleted: [],
      timeoutMs: 60_000,
      memoryLimitMb: 2048,
    });
    const text = formatChecks({ status: 'ran', checks: [entry], changed: { added: 0, modified: 1, deleted: 0, files: [] }, cache: { hits: 0, needed: 1, ratePercent: 0 }, timing: { totalMs: 1, referenceMs: 1, nextMs: 1 }, warnings: [] }).join('\n');
    expect(text).toContain('new 1.0 s (first 1.0 s, slept 412 s + sleep-rerun 0.9 s), peak 100 MB, machine slept 412 s');
  });
});
