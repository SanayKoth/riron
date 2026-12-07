import type { CheckId, CheckResult, TestEntry, TestStatus } from '../../src/checks/types.js';

export function result(checkId: CheckId, extra: Partial<CheckResult> = {}): CheckResult {
  return {
    checkId,
    scriptName: checkId,
    scriptText: `run ${checkId}`,
    argv: ['npm', 'run', checkId],
    mode: 'status',
    scope: 'full',
    endReason: 'exited',
    exitCode: 0,
    signal: null,
    durationMs: 1000,
    peakRssMb: 100,
    outputTail: [],
    notes: [],
    ...extra,
  };
}

export function test(file: string, name: string, status: TestStatus = 'passed', extra: Partial<TestEntry> = {}): TestEntry {
  return { key: `${file}::${name}`, file, name, status, ...extra };
}

export function testsResult(tests: TestEntry[], extra: Partial<CheckResult> = {}): CheckResult {
  const failed = tests.some((entry) => entry.status === 'failed');
  return result('test', { mode: 'tests', tests, exitCode: failed ? 1 : 0, ...extra });
}

export function diagResult(checkId: 'build' | 'typecheck', keys: string[], extra: Partial<CheckResult> = {}): CheckResult {
  return result(checkId, { mode: keys.length > 0 ? 'diagnostics' : 'status', diagnostics: keys, exitCode: keys.length > 0 ? 2 : 0, ...extra });
}
