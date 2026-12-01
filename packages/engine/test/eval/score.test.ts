import { describe, expect, it } from 'vitest';
import { CaseValidationError, validateCase } from '../../src/eval/case.js';
import { findingMatches, formatSummary, httpProbeMatches, probeMatches, score, scoreRun } from '../../src/eval/score.js';
import type {
  CaseRun,
  CaseTags,
  EvalCase,
  ExpectedFinding,
  ExpectedProbe,
  RunFinding,
  RunProbeInfo,
  RunVerdict,
} from '../../src/eval/types.js';

const TAGS = (over: Partial<CaseTags> = {}): CaseTags => ({
  severity: 'high',
  category: 'crash',
  layer: 'route',
  probeType: 'generated-http',
  ...over,
});

function http(method: string, path: string, sentPath: string = path): RunProbeInfo {
  return { description: `${method} ${path}`, kind: 'http', method, path, sentPath };
}
function cli(bin: string, args: string[]): RunProbeInfo {
  return { description: [bin, ...args].join(' '), kind: 'cli', bin, args };
}
function finding(kind: string, probe?: RunProbeInfo): RunFinding {
  return { kind, ...(probe === undefined ? {} : { probe }), summary: `${kind} ${probe?.description ?? ''}` };
}
function run(caseId: string, status: CaseRun['status'], findings: RunFinding[] = [], verdicts: RunVerdict[] = [], repeat = 1): CaseRun {
  return { caseId, repeat, status, findings, verdicts, timing: { totalMs: 1, setupMs: 1, diffMs: 1 }, errors: [] };
}
function bug(id: string, findings: ExpectedFinding[], tags: CaseTags, alsoValid?: EvalCase['expect']['alsoValid']): EvalCase {
  return {
    id,
    app: 'app',
    type: 'bug',
    description: id,
    expect: { outcome: 'finding', findings, ...(alsoValid === undefined ? {} : { alsoValid }) },
    tags,
  };
}
function clean(id: string): EvalCase {
  return { id, app: 'app', type: 'clean', description: id, expect: { outcome: 'no-finding' } };
}
const entry = (method: string, path: string, kind: ExpectedFinding['kind'] = 'new-failure'): ExpectedFinding => ({
  kind,
  probe: { kind: 'http', method, path },
});

describe('path matching', () => {
  it('an entry template matches a probe bound to a value', () => {
    expect(httpProbeMatches({ method: 'GET', path: '/todos/:id' }, { method: 'GET', path: '/todos/t-41' })).toBe(true);
    expect(probeMatches({ kind: 'http', method: 'GET', path: '/todos/:id' }, http('GET', '/todos/:id', '/todos/t-41'))).toBe(true);
  });
  it('a concrete entry matches a probe that sent that value', () => {
    expect(probeMatches({ kind: 'http', method: 'GET', path: '/todos/t-999' }, http('GET', '/todos/:id', '/todos/t-999'))).toBe(true);
  });
  it('a concrete entry does not match a probe bound to another value', () => {
    expect(probeMatches({ kind: 'http', method: 'GET', path: '/todos/t-999' }, http('GET', '/todos/:id', '/todos/t-41'))).toBe(false);
  });
  it('a concrete entry does not match a probe left as a template (no binding recorded)', () => {
    expect(probeMatches({ kind: 'http', method: 'GET', path: '/todos/t-999' }, http('GET', '/todos/:id', '/todos/:id'))).toBe(false);
    expect(probeMatches({ kind: 'http', method: 'GET', path: '/todos/:id' }, http('GET', '/todos/:id', '/todos/:id'))).toBe(true);
  });
  it('ignores the query string and requires the same segment count and method', () => {
    expect(httpProbeMatches({ method: 'GET', path: '/search?q=a' }, { method: 'GET', path: '/search' })).toBe(true);
    expect(httpProbeMatches({ method: 'GET', path: '/search' }, { method: 'GET', path: '/search?q=milk' })).toBe(true);
    expect(httpProbeMatches({ method: 'GET', path: '/todos/:id' }, { method: 'GET', path: '/todos' })).toBe(false);
    expect(httpProbeMatches({ method: 'GET', path: '/todos' }, { method: 'GET', path: '/todos/t-41' })).toBe(false);
    expect(httpProbeMatches({ method: 'GET', path: '/todos' }, { method: 'POST', path: '/todos' })).toBe(false);
  });
  it('falls back to the template path for old results without sentPath', () => {
    const old = { description: 'GET /todos', kind: 'http', method: 'GET', path: '/todos' } as unknown as RunProbeInfo;
    expect(probeMatches({ kind: 'http', method: 'GET', path: '/todos' }, old)).toBe(true);
  });
  it('CLI probes compare the bin and the args exactly', () => {
    const expected: ExpectedProbe = { kind: 'cli', bin: 'notes', args: ['list'] };
    expect(probeMatches(expected, cli('notes', ['list']))).toBe(true);
    expect(probeMatches(expected, cli('notes', ['list', '--json']))).toBe(false);
    expect(probeMatches(expected, cli('notes', []))).toBe(false);
    expect(probeMatches(expected, cli('other', ['list']))).toBe(false);
    expect(probeMatches(expected, http('GET', '/list'))).toBe(false);
  });
});

describe('"kind": "any"', () => {
  const any = entry('GET', '/todos', 'any');
  it('matches a new-failure on that probe', () => {
    expect(findingMatches(any, finding('new-failure', http('GET', '/todos')))).toBe(true);
  });
  it('matches a finding kind the scorer does not know, which counts as caught and valid', () => {
    const testCase = bug('app/bug-x', [any], TAGS());
    const scored = scoreRun(run(testCase.id, 'compared', [finding('wrong-result', http('GET', '/todos'))]), testCase);
    expect(scored.outcome).toBe('caught');
    expect(scored.validFindings).toBe(1);
    expect(scored.invalidFindings).toBe(0);
  });
  it('does not match the same kind on a different probe', () => {
    expect(findingMatches(any, finding('new-failure', http('GET', '/stats')))).toBe(false);
  });
  it('never matches new-version-fails-to-start', () => {
    expect(findingMatches(any, finding('new-version-fails-to-start'))).toBe(false);
  });
  it('the case validator rejects "any" without a probe', () => {
    expect(() =>
      validateCase({
        id: 'app/bug-x',
        app: 'app',
        type: 'bug',
        description: 'x',
        expect: { outcome: 'finding', findings: [{ kind: 'any' }] },
        tags: TAGS(),
      }),
    ).toThrow(CaseValidationError);
  });
});

describe('scoring', () => {
  const bugA = bug('app/bug-a', [entry('GET', '/a')], TAGS({ severity: 'high', category: 'crash' }));
  const bugB = bug('app/bug-b', [entry('GET', '/b')], TAGS({ severity: 'medium', category: 'wrong-result', layer: 'data' }));
  const bugC = bug('app/bug-c', [entry('GET', '/c')], TAGS({ severity: 'low', category: 'hang', layer: 'middleware', probeType: 'startup' }));
  const cleanX = clean('app/clean-x');
  const cleanY = clean('app/clean-y');
  const corpus = { version: 'v0', cases: [bugA, bugB, bugC, cleanX, cleanY] };

  it('computes exact numbers', () => {
    const results = {
      corpusVersion: 'v0',
      runs: [
        run('app/bug-a', 'compared', [finding('new-failure', http('GET', '/a')), finding('new-failure', http('GET', '/zzz'))]), // 1 valid, 1 invalid; caught
        run('app/bug-b', 'compared', [], [{ probeId: 'p', probe: http('GET', '/b'), verdict: 'changed' }]), // change-only
        run('app/bug-c', 'could-not-verify'),
        run('app/clean-x', 'compared', [finding('new-failure', http('GET', '/x'))]), // false positive
        run('app/clean-y', 'compared'), // ok
      ],
    };
    const s = score(results, corpus);
    expect(s.runs).toBe(5);
    expect(s.completedInspections).toBe(4);
    expect(s.completedCleanRuns).toBe(2);
    expect(s.outcomes).toEqual({ caught: 1, 'change-only': 1, 'could-not-verify': 1, 'false-positive': 1, ok: 1 });
    expect(s.couldNotVerify).toMatchObject({ numerator: 1, denominator: 5, percent: 20 });
    expect(s.precision).toMatchObject({ numerator: 1, denominator: 3 });
    expect(s.precision.percent).toBeCloseTo(33.333, 2);
    expect(s.falsePositivesPer100).toMatchObject({ invalid: 2, completed: 4, per100: 50 });
    expect(s.falsePositivesPer100CleanOnly).toMatchObject({ invalid: 1, completed: 2, per100: 50 });
    expect(s.recall).toMatchObject({ numerator: 1, denominator: 3 });
    expect(s.recallBy.severity).toEqual({
      high: { numerator: 1, denominator: 1, percent: 100 },
      medium: { numerator: 0, denominator: 1, percent: 0 },
      low: { numerator: 0, denominator: 1, percent: 0 },
    });
    expect(s.recallBy.category.crash).toMatchObject({ numerator: 1, denominator: 1 });
    expect(s.recallBy.category['wrong-result']).toMatchObject({ numerator: 0, denominator: 1 });
    expect(s.recallBy.layer.route).toMatchObject({ numerator: 1, denominator: 1 });
    expect(s.recallBy.probeType.startup).toMatchObject({ numerator: 0, denominator: 1 });
    expect(s.confirmed.precision).toContain('n/a');
  });

  it('precision is n/a (not 0 or 100) when there are no findings', () => {
    const s = score({ corpusVersion: 'v0', runs: [run('app/clean-y', 'compared'), run('app/bug-a', 'compared')] }, corpus);
    expect(s.precision).toEqual({ numerator: 0, denominator: 0, percent: null });
    expect(formatSummary(s)).toContain('suspected precision: n/a');
  });

  it('a could-not-verify bug run is not caught and not an inspection', () => {
    const s = score({ corpusVersion: 'v0', runs: [run('app/bug-a', 'could-not-verify')] }, corpus);
    expect(s.completedInspections).toBe(0);
    expect(s.recall).toMatchObject({ numerator: 0, denominator: 1 });
    expect(s.falsePositivesPer100.per100).toBeNull();
    expect(s.runScores[0]?.outcome).toBe('could-not-verify');
  });

  it('an error run counts as not caught and is listed', () => {
    const s = score({ corpusVersion: 'v0', runs: [run('app/bug-a', 'error')] }, corpus);
    expect(s.outcomes).toEqual({ error: 1 });
    expect(s.completedInspections).toBe(0);
    expect(s.recall.numerator).toBe(0);
  });

  it('an unlisted finding on a bug case is invalid and does not make it caught', () => {
    const scored = scoreRun(run('app/bug-a', 'compared', [finding('new-failure', http('GET', '/other'))]), bugA);
    expect(scored.outcome).toBe('missed');
    expect(scored.invalidFindings).toBe(1);
    const both = scoreRun(run('app/bug-a', 'compared', [finding('new-failure', http('GET', '/other')), finding('new-failure', http('GET', '/a'))]), bugA);
    expect(both.outcome).toBe('caught');
    expect(both.validFindings).toBe(1);
    expect(both.invalidFindings).toBe(1);
  });

  it('alsoValid entries and "any" make side-effect findings valid, without making the bug caught', () => {
    const withList = bug('app/bug-l', [entry('GET', '/a')], TAGS(), [entry('GET', '/side')]);
    const listed = scoreRun(run('app/bug-l', 'compared', [finding('new-failure', http('GET', '/side'))]), withList);
    expect(listed.validFindings).toBe(1);
    expect(listed.outcome).toBe('missed');
    const withAny = bug('app/bug-any', [entry('GET', '/a')], TAGS(), 'any');
    const anyRun = scoreRun(run('app/bug-any', 'compared', [finding('new-failure', http('GET', '/q')), finding('new-version-fails-to-start')]), withAny);
    expect(anyRun.validFindings).toBe(2);
    expect(anyRun.invalidFindings).toBe(0);
  });

  it('change-only versus missed', () => {
    const verdict = (v: string, path = '/b'): RunVerdict => ({ probeId: 'p', probe: http('GET', path), verdict: v });
    for (const v of ['changed', 'only-in-new', 'only-in-reference']) {
      expect(scoreRun(run('app/bug-b', 'compared', [], [verdict(v)]), bugB).outcome).toBe('change-only');
    }
    expect(scoreRun(run('app/bug-b', 'compared', [], [verdict('same')]), bugB).outcome).toBe('missed');
    expect(scoreRun(run('app/bug-b', 'compared', [], [verdict('changed', '/elsewhere')]), bugB).outcome).toBe('missed');
    expect(scoreRun(run('app/bug-b', 'new-version-fails-to-start', []), bugB).outcome).toBe('missed');
  });

  it('a new-version-fails-to-start entry matches a finding without a probe', () => {
    const startup = bug('app/bug-s', [{ kind: 'new-version-fails-to-start' }], TAGS({ category: 'startup', layer: 'startup', probeType: 'startup' }));
    const scored = scoreRun(run('app/bug-s', 'new-version-fails-to-start', [finding('new-version-fails-to-start')]), startup);
    expect(scored.outcome).toBe('caught');
    expect(scored.completed).toBe(true);
  });

  it('any finding on a clean case is invalid', () => {
    const scored = scoreRun(run('app/clean-x', 'new-version-fails-to-start', [finding('new-version-fails-to-start')]), cleanX);
    expect(scored.outcome).toBe('false-positive');
    expect(scored.invalidFindings).toBe(1);
  });

  it('lists inconsistent cases across repeats', () => {
    const s = score(
      {
        corpusVersion: 'v0',
        runs: [
          run('app/bug-a', 'compared', [finding('new-failure', http('GET', '/a'))], [], 1),
          run('app/bug-a', 'compared', [], [], 2),
          run('app/clean-y', 'compared', [], [], 1),
          run('app/clean-y', 'compared', [], [], 2),
        ],
      },
      corpus,
    );
    expect(s.repeats).toBe(2);
    expect(s.inconsistent).toEqual([{ caseId: 'app/bug-a', outcomes: ['caught', 'missed'] }]);
    expect(formatSummary(s)).toContain('app/bug-a: caught, missed');
  });

  it('rejects results for a case the corpus does not have', () => {
    expect(() => score({ corpusVersion: 'v0', runs: [run('app/nope', 'compared')] }, corpus)).toThrow(/not in the corpus/);
  });

  it('the printed summary shows counts, targets and the completed clean run count next to both false-positive lines', () => {
    const s = score(
      {
        corpusVersion: 'v0',
        runs: [
          run('app/bug-a', 'compared', [finding('new-failure', http('GET', '/a'))]),
          run('app/clean-x', 'compared', [finding('new-failure', http('GET', '/x'))]),
          run('app/clean-y', 'compared'),
        ],
      },
      corpus,
    );
    const text = formatSummary(s);
    expect(text).toContain('suspected precision: 1/2 = 50.0 %');
    expect(text).toContain('suspected false positives per 100 inspections: 1 / 3 = 33.3 (completed clean runs: 2)');
    expect(text).toContain('suspected false positives per 100 inspections, clean cases only: 1 / 2 = 50.0 (completed clean runs: 2)');
    expect(text).toContain('planted-bug recall: 1/1 = 100.0 %');
    expect(text).toContain('confirmed precision: n/a: no confirmed findings until the gate (Task 10)');
    expect(text).toContain('beta target');
    const lines = text.split('\n');
    const fp = lines.findIndex((line) => line.includes('app/clean-x: false-positive'));
    const ok = lines.findIndex((line) => line.includes('app/clean-y: ok'));
    expect(fp).toBeGreaterThan(-1);
    expect(fp).toBeLessThan(ok);
  });
});

describe('case validator', () => {
  const good = {
    id: 'app/bug-x',
    app: 'app',
    type: 'bug',
    description: 'x',
    expect: { outcome: 'finding', findings: [{ kind: 'new-failure', probe: { kind: 'http', method: 'GET', path: '/x' } }] },
    tags: TAGS(),
  };
  it('accepts a valid bug and rejects unknown fields at every level', () => {
    expect(validateCase(good).id).toBe('app/bug-x');
    expect(() => validateCase({ ...good, extra: 1 })).toThrow(/unknown field/);
    expect(() => validateCase({ ...good, expect: { ...good.expect, extra: 1 } })).toThrow(/unknown field/);
    expect(() => validateCase({ ...good, tags: { ...TAGS(), extra: 'x' } })).toThrow(/unknown field/);
    expect(() => validateCase({ ...good, expect: { outcome: 'finding', findings: [{ kind: 'new-failure', probe: { kind: 'http', method: 'GET', path: '/x', extra: 1 } }] } })).toThrow(/unknown field/);
  });
  it('rejects bad tags, empty findings, and misplaced probes', () => {
    expect(() => validateCase({ ...good, tags: { ...TAGS(), severity: 'urgent' } })).toThrow(/severity/);
    expect(() => validateCase({ ...good, expect: { outcome: 'finding', findings: [] } })).toThrow(/at least one/);
    expect(() => validateCase({ ...good, expect: { outcome: 'finding', findings: [{ kind: 'new-version-fails-to-start', probe: { kind: 'http', method: 'GET', path: '/x' } }] } })).toThrow(/no probe/);
    expect(() => validateCase({ ...good, expect: { outcome: 'finding', findings: [{ kind: 'new-failure' }] } })).toThrow(/needs a probe/);
    expect(() => validateCase({ ...good, expect: { outcome: 'no-finding' } })).toThrow(/finding/);
  });
  it('accepts alsoValid "any" and rejects it on clean cases; clean cases take no tags', () => {
    expect(validateCase({ ...good, expect: { ...good.expect, alsoValid: 'any' } }).expect.alsoValid).toBe('any');
    const cleanCase = { id: 'app/clean-x', app: 'app', type: 'clean', description: 'x', expect: { outcome: 'no-finding' } };
    expect(validateCase(cleanCase).type).toBe('clean');
    expect(() => validateCase({ ...cleanCase, tags: TAGS() })).toThrow(/tags/);
    expect(() => validateCase({ ...cleanCase, expect: { outcome: 'no-finding', alsoValid: 'any' } })).toThrow(/alsoValid/);
    expect(() => validateCase({ ...cleanCase, id: 'app/bug-x' })).toThrow(/folder name/);
  });
});
