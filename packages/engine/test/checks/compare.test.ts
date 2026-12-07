import { describe, expect, it } from 'vitest';
import { adaptiveTimeoutMs, applyFlakeGuard, buildFindings, judgeCheck, scriptSignal, testSignals } from '../../src/checks/compare.js';
import type { CompareInput, SideOutcome } from '../../src/checks/compare.js';
import type { DetectedCheck } from '../../src/checks/scripts.js';
import type { CheckId, CheckResult } from '../../src/checks/types.js';
import { diagResult, result, test, testsResult } from './helpers.js';

const script = (id: CheckId, text = `run ${id}`): DetectedCheck => ({ id, scriptName: id, scriptText: text });
const ok = (value: CheckResult, cached = false): SideOutcome => ({ kind: 'result', result: value, cached });

function judge(id: CheckId, reference: SideOutcome, next: SideOutcome, extra: Partial<CompareInput> = {}) {
  return judgeCheck({
    id,
    referenceScript: script(id),
    nextScript: script(id),
    reference,
    next,
    deleted: [],
    timeoutMs: 100_000,
    memoryLimitMb: 2048,
    ...extra,
  });
}

describe('verdicts for exit-status checks', () => {
  it.each([
    [0, 0, 'same-pass'],
    [0, 1, 'new-failure'],
    [1, 1, 'same-fail'],
    [1, 0, 'fixed'],
  ] as const)('reference exit %i, new exit %i is %s', (before, after, verdict) => {
    const entry = judge('lint', ok(result('lint', { exitCode: before })), ok(result('lint', { exitCode: after })));
    expect(entry.verdict).toBe(verdict);
  });

  it('is absent when neither version has the script, and could-not-verify when only one has it', () => {
    expect(judge('lint', { kind: 'skipped' }, { kind: 'skipped' }, { referenceScript: undefined, nextScript: undefined }).verdict).toBe('absent');
    const onlyNew = judge('lint', ok(result('lint')), ok(result('lint')), { referenceScript: undefined });
    expect(onlyNew.verdict).toBe('could-not-verify');
    expect(onlyNew.reason).toContain('the reference has no lint script');
    expect(judge('lint', ok(result('lint')), ok(result('lint')), { nextScript: undefined }).reason).toContain('the new version has no lint script');
  });
});

describe('TypeScript diagnostics', () => {
  it('a new key is a new failure; an existing key is same-fail even when its line moved', () => {
    const existing = ['src/legacy.ts: TS2353: bad'];
    expect(judge('typecheck', ok(diagResult('typecheck', existing)), ok(diagResult('typecheck', existing))).verdict).toBe('same-fail');
    const worse = judge('typecheck', ok(diagResult('typecheck', existing)), ok(diagResult('typecheck', [...existing, 'src/a.ts: TS2339: no property'])));
    expect(worse.verdict).toBe('new-failure');
    expect(worse.newItems).toEqual(['src/a.ts: TS2339: no property']);
    expect(worse.detail).toBe('1 new error');
  });

  it('counts a multiset: a second identical error is new', () => {
    const key = 'src/a.ts: TS2304: Cannot find name x.';
    const entry = judge('typecheck', ok(diagResult('typecheck', [key])), ok(diagResult('typecheck', [key, key])));
    expect(entry.verdict).toBe('new-failure');
    expect(entry.newItems).toEqual([key]);
  });

  it('a clean reference and a failing new version with diagnostics is a new failure; fewer errors is fixed', () => {
    expect(judge('typecheck', ok(result('typecheck')), ok(diagResult('typecheck', ['a: TS1: x']))).verdict).toBe('new-failure');
    expect(judge('typecheck', ok(diagResult('typecheck', ['a: TS1: x'])), ok(result('typecheck'))).verdict).toBe('fixed');
    expect(judge('typecheck', ok(result('typecheck')), ok(result('typecheck'))).verdict).toBe('same-pass');
  });

  it('falls back to exit status when the failure left no diagnostics', () => {
    const entry = judge('typecheck', ok(result('typecheck')), ok(result('typecheck', { exitCode: 1 })));
    expect(entry.verdict).toBe('new-failure');
    expect(entry.detail).toBe('exit code 1');
  });

  it('build and typecheck with the same new diagnostics make one finding that lists both', () => {
    const key = 'src/a.ts: TS2339: no property';
    const build = judge('build', ok(result('build')), ok(diagResult('build', [key])));
    const typecheck = judge('typecheck', ok(result('typecheck')), ok(diagResult('typecheck', [key])));
    const findings = buildFindings([build, typecheck]);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ kind: 'check-regression', label: 'suspected', evidence: { checks: ['typecheck', 'build'], items: [key] } });
    // different diagnostics stay two findings
    const other = judge('build', ok(result('build')), ok(diagResult('build', ['src/b.ts: TS2304: nope'])));
    expect(buildFindings([other, typecheck])).toHaveLength(2);
  });
});

describe('test results', () => {
  const ref = testsResult([test('a.test.ts', 'one'), test('a.test.ts', 'two'), test('b.test.ts', 'three', 'failed')]);

  it('a test that passed and now fails is a new failure; one that failed before is not', () => {
    const next = testsResult([test('a.test.ts', 'one'), test('a.test.ts', 'two', 'failed'), test('b.test.ts', 'three', 'failed')], { scope: 'related' });
    const entry = judge('test', ok(ref, true), ok(next));
    expect(entry.verdict).toBe('new-failure');
    expect(entry.newItems).toEqual(['a.test.ts::two']);
    expect(entry.sameFailCount).toBe(1);
    expect(entry.scope).toBe('related');
  });

  it('a new test that fails is a new failure (3b)', () => {
    const next = testsResult([test('a.test.ts', 'brand new', 'failed', { failure: 'AssertionError' })], { scope: 'related' });
    const entry = judge('test', ok(ref), ok(next));
    expect(entry.verdict).toBe('new-failure');
    expect(entry.newItems).toEqual(['a.test.ts::brand new']);
  });

  it('a new test that fails only for a missing snapshot is a message, not a finding (3b)', () => {
    const next = testsResult([test('a.test.ts', 'snaps', 'failed', { missingSnapshot: true })], { scope: 'related' });
    const entry = judge('test', ok(ref), ok(next));
    expect(entry.verdict).toBe('same-pass');
    expect(entry.notes).toContain('new test needs a snapshot: snaps');
    expect(buildFindings([entry])).toEqual([]);
  });

  it('fixed, same-pass and same-fail', () => {
    expect(judge('test', ok(ref), ok(testsResult([test('b.test.ts', 'three')], { scope: 'related' }))).verdict).toBe('fixed');
    expect(judge('test', ok(ref), ok(testsResult([test('a.test.ts', 'one')], { scope: 'related' }))).verdict).toBe('same-pass');
    expect(judge('test', ok(ref), ok(testsResult([test('b.test.ts', 'three', 'failed')], { scope: 'related' }))).verdict).toBe('same-fail');
  });

  it('a failing test file that failed to load is a new failure', () => {
    const next = testsResult([test('a.test.ts', '(test file failed to run)', 'failed', { fileFailure: true })], { scope: 'related' });
    expect(judge('test', ok(ref), ok(next)).verdict).toBe('new-failure');
  });
});

describe('kills, timeouts and memory (3a)', () => {
  it.each(['riron-timeout', 'killed-externally', 'riron-memory-limit'] as const)('a reference that ended with %s is could-not-verify', (endReason) => {
    const entry = judge('typecheck', ok(result('typecheck', { endReason, exitCode: null })), ok(result('typecheck')));
    expect(entry.verdict).toBe('could-not-verify');
  });

  it('an external kill of the new version is could-not-verify', () => {
    const entry = judge('typecheck', ok(result('typecheck')), ok(result('typecheck', { endReason: 'killed-externally', exitCode: null, signal: 'SIGKILL' })));
    expect(entry.verdict).toBe('could-not-verify');
    expect(entry.reason).toContain('SIGKILL');
  });

  it('a timeout of the new version is a new failure only when the reference took under half the limit', () => {
    const hung = result('build', { endReason: 'riron-timeout', exitCode: null });
    expect(judge('build', ok(result('build', { durationMs: 49_000 })), ok(hung)).verdict).toBe('new-failure');
    expect(judge('build', ok(result('build', { durationMs: 51_000 })), ok(hung)).verdict).toBe('could-not-verify');
  });

  it('the hang rule is judged against the limit the new version ran under, and the detail names it', () => {
    const hung = result('test', { endReason: 'riron-timeout', exitCode: null, timeoutMs: 30_000 });
    const hang = judge('test', ok(result('test', { durationMs: 500 })), ok(hung), { timeoutMs: 600_000 });
    expect(hang.verdict).toBe('new-failure');
    expect(hang.detail).toBe('hang: killed at 30 s; reference 0.5 s');
    expect(hang.timeoutMs).toBe(30_000);
    expect(hang.newItems).toEqual(['hang: killed at 30 s; reference 0.5 s']);
    // the reference needed over half of the limit it ran under: not a hang, though it is far below the configured limit
    expect(judge('test', ok(result('test', { durationMs: 20_000 })), ok(hung), { timeoutMs: 600_000 }).verdict).toBe('could-not-verify');
  });

  it('a memory kill of the new version is a new failure only when the reference peaked under half the limit', () => {
    const big = result('build', { endReason: 'riron-memory-limit', exitCode: null });
    expect(judge('build', ok(result('build', { peakRssMb: 1000 })), ok(big)).verdict).toBe('new-failure');
    expect(judge('build', ok(result('build', { peakRssMb: 1100 })), ok(big)).verdict).toBe('could-not-verify');
  });

  it('a setup error or a skipped side is could-not-verify', () => {
    expect(judge('lint', { kind: 'error', message: 'no node_modules' }, ok(result('lint'))).verdict).toBe('could-not-verify');
    expect(judge('lint', ok(result('lint')), { kind: 'error', message: 'boom' }).verdict).toBe('could-not-verify');
  });
});

describe('the flake guard (3a)', () => {
  const ref = testsResult([test('a.test.ts', 'one')]);
  const failedNext = testsResult([test('a.test.ts', 'one'), test('a.test.ts', 'flaky one', 'failed')], { scope: 'related' });
  const entry = () => judge('test', ok(ref), ok(failedNext));

  it('a failure that passes on re-run is flaky, with both runs recorded and no finding', () => {
    const first = entry();
    const again = testsResult([test('a.test.ts', 'flaky one')], { durationMs: 500 });
    const guarded = applyFlakeGuard(first, first.newFailedTests ?? [], failedNext, again);
    expect(guarded.verdict).toBe('flaky');
    expect(guarded.flake).toMatchObject({ failedFirst: ['a.test.ts::flaky one'], failedAgain: [], rerunMs: 500 });
    expect(buildFindings([guarded])).toEqual([]);
  });

  it('a failure that fails again stays a new failure', () => {
    const first = entry();
    const again = testsResult([test('a.test.ts', 'flaky one', 'failed')]);
    const guarded = applyFlakeGuard(first, first.newFailedTests ?? [], failedNext, again);
    expect(guarded.verdict).toBe('new-failure');
    expect(guarded.newItems).toEqual(['a.test.ts::flaky one']);
  });

  it('a re-run that was killed says nothing: the failures of the first run stand, and the note says why', () => {
    const first = entry();
    const hung = testsResult([], { endReason: 'riron-timeout', exitCode: null, mode: 'status', durationMs: 30_000, timeoutMs: 30_000 });
    const guarded = applyFlakeGuard(first, first.newFailedTests ?? [], failedNext, hung);
    expect(guarded.verdict).toBe('new-failure');
    expect(guarded.newItems).toEqual(['a.test.ts::flaky one']);
    expect(guarded.flake).toMatchObject({ failedAgain: ['a.test.ts::flaky one'], rerunEndReason: 'riron-timeout', rerunTimeoutMs: 30_000, rerunMs: 30_000 });
    expect(guarded.notes.join('\n')).toContain('re-run did not finish (it hung: killed at 30 s)');
  });

  it('a plain script with no per-test results is re-run as a whole', () => {
    const first = judge('test', ok(result('test')), ok(result('test', { exitCode: 1 })));
    expect(applyFlakeGuard(first, [], result('test', { exitCode: 1 }), result('test')).verdict).toBe('flaky');
    expect(applyFlakeGuard(first, [], result('test', { exitCode: 1 }), result('test', { exitCode: 1 })).verdict).toBe('new-failure');
  });
});

describe('the adaptive time limit of the new version', () => {
  it('is max(30 s, 5 x the reference duration), capped by the configured limit', () => {
    expect(adaptiveTimeoutMs(600_000, 500)).toBe(30_000);
    expect(adaptiveTimeoutMs(600_000, 0)).toBe(30_000);
    expect(adaptiveTimeoutMs(600_000, 6_000)).toBe(30_000);
    expect(adaptiveTimeoutMs(600_000, 20_000)).toBe(100_000);
    expect(adaptiveTimeoutMs(600_000, 400_000)).toBe(600_000); // 5 x 400 s is capped
    expect(adaptiveTimeoutMs(10_000, 500)).toBe(10_000); // a configured limit below the floor stays
  });

  it('is the configured limit without a reference duration', () => {
    expect(adaptiveTimeoutMs(600_000, undefined)).toBe(600_000);
    expect(adaptiveTimeoutMs(300_000, undefined, { floorMs: 1000 })).toBe(300_000);
  });

  it('takes a floor and a factor for tests', () => {
    expect(adaptiveTimeoutMs(600_000, 500, { floorMs: 1500 })).toBe(2500);
    expect(adaptiveTimeoutMs(600_000, 200, { floorMs: 1500 })).toBe(1500);
    expect(adaptiveTimeoutMs(600_000, 200, { floorMs: 1500, factor: 20 })).toBe(4000);
  });
});

describe('test-weakening signals (3c): recorded, never a finding', () => {
  it('reports a changed script and keeps the verdict', () => {
    const entry = judge('test', ok(result('test')), ok(result('test')), { nextScript: script('test', 'vitest run --exclude x') });
    expect(entry.verdict).toBe('same-pass');
    expect(entry.signals.map((signal) => signal.message)).toEqual(['test script changed: "run test" → "vitest run --exclude x"']);
    expect(entry.signals[0]?.kind).toBe('test-script-changed');
    expect(scriptSignal('lint', script('lint', 'a'), script('lint', 'a'))).toBeUndefined();
    expect(scriptSignal('build', script('build', 'a'), script('build', 'b'))?.kind).toBe('build-script-changed');
    expect(buildFindings([entry])).toEqual([]);
  });

  it('reports newly skipped tests', () => {
    const ref = testsResult([test('a.test.ts', 'one'), test('a.test.ts', 'two')]);
    const next = testsResult([test('a.test.ts', 'one', 'skipped'), test('a.test.ts', 'two', 'todo')], { scope: 'related' });
    const entry = judge('test', ok(ref), ok(next));
    expect(entry.verdict).toBe('same-pass');
    expect(entry.signals).toMatchObject([{ kind: 'newly-skipped', message: 'newly skipped: 2', names: ['a.test.ts::one', 'a.test.ts::two'] }]);
  });

  it('related mode: a turn that changes one source file in a project with 10 test files reports removed tests: 0', () => {
    const files = Array.from({ length: 10 }, (_, index) => `t${index}.test.ts`);
    const ref = testsResult(files.flatMap((file) => [test(file, 'a'), test(file, 'b')]));
    const next = testsResult([test('t3.test.ts', 'a'), test('t3.test.ts', 'b')], { scope: 'related' });
    expect(testSignals(ref, next, [])).toEqual([]);
    expect(judge('test', ok(ref), ok(next)).signals).toEqual([]);
  });

  it('related mode: a test deleted from a selected file is reported', () => {
    const files = Array.from({ length: 10 }, (_, index) => `t${index}.test.ts`);
    const ref = testsResult(files.flatMap((file) => [test(file, 'a'), test(file, 'b')]));
    const next = testsResult([test('t3.test.ts', 'a')], { scope: 'related' });
    expect(testSignals(ref, next, [])).toMatchObject([{ kind: 'removed-tests', message: 'removed tests: 1', names: ['t3.test.ts::b'] }]);
  });

  it('related mode: the tests of a deleted test file are reported', () => {
    const ref = testsResult([test('gone.test.ts', 'a'), test('gone.test.ts', 'b'), test('kept.test.ts', 'c')]);
    const next = testsResult([], { scope: 'related' });
    expect(testSignals(ref, next, ['gone.test.ts'])).toMatchObject([{ kind: 'removed-tests', message: 'removed tests: 2' }]);
  });

  it('a test file that was run but failed to load does not also count as removed', () => {
    const ref = testsResult([test('a.test.ts', 'one')]);
    const next = testsResult([test('a.test.ts', '(test file failed to run)', 'failed', { fileFailure: true })], { scope: 'related' });
    expect(testSignals(ref, next, [])).toEqual([]);
  });

  it('a script that excludes a file (full run) does not make that file removed unless it was deleted', () => {
    const ref = testsResult([test('a.test.ts', 'one'), test('b.test.ts', 'two')]);
    const next = testsResult([test('a.test.ts', 'one')]);
    expect(testSignals(ref, next, [])).toEqual([]);
  });
});
