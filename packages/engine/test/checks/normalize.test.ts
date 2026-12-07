import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { newKeys, normalizeText, parseDiagnosticLine, parseDiagnostics, parseTestReport, stripAnsi } from '../../src/checks/normalize.js';

const fixture = (name: string): string => readFileSync(join(import.meta.dirname, '..', 'fixtures', 'checks', name), 'utf8');

describe('normalizeText', () => {
  it('strips ANSI codes, replaces run-copy paths and timings, and masks volatile tokens', () => {
    const text = '\u001b[31mFAIL\u001b[0m /runs/abc/app/src/a.ts took 12ms, total 1.5s at 2026-12-04T10:11:12.123Z id 0123456789abcdef0123456789abcdef';
    const out = normalizeText(text, { dirs: ['/runs/abc/app'] });
    expect(out).toBe('FAIL <rundir>/src/a.ts took <duration>, total <duration> at <timestamp> id <token>');
    expect(stripAnsi('\u001b[1mx\u001b[22m')).toBe('x');
  });

  it('replaces the longest folder first', () => {
    expect(normalizeText('/runs/a/app/x and /runs/a/y', { dirs: ['/runs/a/app', '/runs/a'] })).toBe('<rundir>/x and <rundir>/y');
  });
});

describe('TypeScript diagnostics', () => {
  it('keys each diagnostic by file, code and message, never by line', () => {
    const lines = fixture('tsc-output.txt').split('\n');
    expect(parseDiagnostics(lines)).toEqual([
      "(no file): TS18003: No inputs were found in config file '/tmp/x/tsconfig.json'.",
      "src/cli.ts: TS2305: Module '\"./table.ts\"' has no exported member 'formatTable'.",
      "src/legacy.ts: TS2353: Object literal may only specify known properties, and 'trim' does not exist in type '{ delimiter: string; }'.",
      'src/pretty.ts: TS2304: Cannot find name \'foo\'.',
      "src/server.ts: TS2322: Type '{ code: number; body: { chunks: string[][]; }; }' is not assignable to type 'HandlerResult'.",
    ]);
  });

  it('a shifted line gives the same key', () => {
    const before = parseDiagnosticLine("src/a.ts(9,72): error TS2353: bad");
    const after = parseDiagnosticLine("src/a.ts(16,72): error TS2353: bad");
    expect(before?.line).toBe(9);
    expect(after?.line).toBe(16);
    expect(parseDiagnostics(['src/a.ts(9,72): error TS2353: bad'])).toEqual(parseDiagnostics(['src/a.ts(16,72): error TS2353: bad']));
  });

  it('counts a multiset: a second identical error is new', () => {
    const one = parseDiagnostics(['src/a.ts(1,1): error TS2304: Cannot find name x.']);
    const two = parseDiagnostics(['src/a.ts(1,1): error TS2304: Cannot find name x.', 'src/a.ts(7,3): error TS2304: Cannot find name x.']);
    expect(newKeys(one, two)).toEqual(['src/a.ts: TS2304: Cannot find name x.']);
    expect(newKeys(two, one)).toEqual([]);
    expect(newKeys([], two)).toEqual(['src/a.ts: TS2304: Cannot find name x. (x2)']);
    expect(newKeys(one, one)).toEqual([]);
  });
});

describe('Vitest and Jest JSON reports', () => {
  const options = { dirs: ['/proj'], appRoot: '/proj' };

  it('reads a Vitest report: statuses, file failures and the snapshot rule', () => {
    const entries = parseTestReport(JSON.parse(fixture('vitest-report.json')), { ...options, hasSnapshot: () => false });
    expect(entries?.map((entry) => [entry.key, entry.status])).toEqual([
      ['src/a.test.ts::add adds', 'passed'],
      ['src/a.test.ts::add fails', 'failed'],
      ['src/a.test.ts::add skipped', 'skipped'],
      ['src/a.test.ts::add todo thing', 'todo'],
      ['src/a.test.ts::add snap', 'failed'],
      ['src/b.test.ts::(test file failed to run)', 'failed'],
    ]);
    const byName = new Map(entries?.map((entry) => [entry.name, entry]));
    expect(byName.get('add snap')?.missingSnapshot).toBe(true); // "mismatched", but the snapshot does not exist
    expect(byName.get('add fails')?.missingSnapshot).toBeUndefined();
    expect(byName.get('add fails')?.failure).toBe('AssertionError: expected 3 to be 4 // Object.is equality');
    expect(byName.get('(test file failed to run)')).toMatchObject({ fileFailure: true });
    expect(byName.get('(test file failed to run)')?.failure).toContain("Cannot find module './nonexistent'");
  });

  it('a Vitest "mismatched" snapshot that exists is a real failure, not a missing snapshot', () => {
    const entries = parseTestReport(JSON.parse(fixture('vitest-report.json')), { ...options, hasSnapshot: (file, key) => file === 'src/a.test.ts' && key === 'add > snap 1' });
    expect(entries?.find((entry) => entry.name === 'add snap')?.missingSnapshot).toBeUndefined();
  });

  it('reads a Jest report, including its CI message for a new snapshot', () => {
    const entries = parseTestReport(JSON.parse(fixture('jest-report.json')), options);
    const byName = new Map(entries?.map((entry) => [entry.name, entry]));
    expect(byName.get('add adds')?.status).toBe('passed');
    expect(byName.get('add fails')?.status).toBe('failed');
    expect(byName.get('add skipped')?.status).toBe('skipped');
    expect(byName.get('add todo thing')?.status).toBe('todo');
    expect(byName.get('add snap')?.missingSnapshot).toBe(true);
    expect(byName.get('add fails')?.missingSnapshot).toBeUndefined();
    expect(byName.get('(test file failed to run)')?.fileFailure).toBe(true);
    expect(entries?.find((entry) => entry.fileFailure)?.file).toBe('src/b.test.js');
  });

  it('gives a repeated name a suffix, and returns null for something that is not a report', () => {
    const report = { testResults: [{ name: '/proj/a.test.ts', status: 'passed', assertionResults: [{ fullName: 'x', status: 'passed' }, { fullName: 'x', status: 'passed' }] }] };
    expect(parseTestReport(report, options)?.map((entry) => entry.key)).toEqual(['a.test.ts::x', 'a.test.ts::x #2']);
    expect(parseTestReport({ nope: 1 }, options)).toBeNull();
    expect(parseTestReport('text', options)).toBeNull();
  });
});
