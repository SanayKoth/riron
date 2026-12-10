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

  it('not-run is neither a change nor a finding: a bug stays missed, a clean case stays ok', () => {
    const notRun: RunVerdict = { probeId: 'p', probe: http('GET', '/b'), verdict: 'not-run' };
    expect(scoreRun(run('app/bug-b', 'compared', [], [notRun]), bugB).outcome).toBe('missed');
    const scored = scoreRun(run('app/clean-x', 'compared', [], [notRun]), clean('app/clean-x'));
    expect(scored.outcome).toBe('ok');
    expect(scored.findings).toEqual([]);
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
    expect(text).toContain('planted-bug recall (checks off): 1/1 = 100.0 %'); // no checks record: the headline figure is the probe stage's alone
    expect(text).toContain('planted-bug recall, probe-only: 1/1 = 100.0 % (what a project with no tests gets)');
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
    expect(validateCase({ ...good, dependencyChange: 'installed' }).dependencyChange).toBe('installed');
    expect(validateCase({ ...good, dependencyChange: 'not-installed' }).dependencyChange).toBe('not-installed');
    expect(validateCase(good).dependencyChange).toBeUndefined();
    expect(() => validateCase({ ...good, dependencyChange: 'yes' })).toThrow(/dependencyChange must be/);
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

describe('fast checks in the eval (Task 7)', () => {
  const regression = (checks: string[]): RunFinding => ({ kind: 'check-regression', checks, summary: `${checks.join(' and ')} now fails` });
  const checksRecord = (over: Partial<NonNullable<CaseRun['checks']>> = {}): NonNullable<CaseRun['checks']> => ({
    status: 'ran',
    latencyMs: 4000,
    cache: { hits: 2, needed: 3 },
    perCheck: [
      { id: 'build', verdict: 'same-pass', referenceMs: 0, nextMs: 1000, referenceCached: true },
      { id: 'test', verdict: 'same-pass', referenceMs: 3000, nextMs: 2000, referenceCached: false },
    ],
    signals: [],
    ...over,
  });
  const bugCase = (findings: ExpectedFinding[], signals?: EvalCase['expect']['signals']): EvalCase => ({
    ...bug('app/bug-x', findings, TAGS()),
    expect: { outcome: 'finding', findings, ...(signals === undefined ? {} : { signals }) },
  });

  it('a check-regression entry matches a check-regression finding, optionally for one check', () => {
    expect(findingMatches({ kind: 'check-regression' }, regression(['typecheck']))).toBe(true);
    expect(findingMatches({ kind: 'check-regression', check: 'typecheck' }, regression(['typecheck', 'build']))).toBe(true);
    expect(findingMatches({ kind: 'check-regression', check: 'lint' }, regression(['typecheck']))).toBe(false);
    expect(findingMatches({ kind: 'check-regression' }, finding('new-failure', http('GET', '/x')))).toBe(false);
    expect(findingMatches({ kind: 'new-failure', probe: { kind: 'http', method: 'GET', path: '/x' } }, regression(['test']))).toBe(false);
  });

  it('a bug caught by a check-regression is caught; a clean case with one is a false positive; a skipped run is a completed inspection', () => {
    const caught = scoreRun(run('app/bug-x', 'compared', [regression(['test'])]), bugCase([{ kind: 'check-regression', check: 'test' }]));
    expect(caught.outcome).toBe('caught');
    const clean: EvalCase = { id: 'app/clean-x', app: 'app', type: 'clean', description: 'x', expect: { outcome: 'no-finding' } };
    expect(scoreRun(run('app/clean-x', 'compared', [regression(['test'])]), clean).outcome).toBe('false-positive');
    const skipped = scoreRun(run('app/clean-x', 'skipped'), clean);
    expect(skipped).toMatchObject({ outcome: 'ok', completed: true });
  });

  it('there is no blanket rule: a check failure that a bug case does not list is invalid, and a listed one is matched by check and test name', () => {
    const probeOnly = bug('app/bug-x', [{ kind: 'new-failure', probe: { kind: 'http', method: 'GET', path: '/x' } }], TAGS());
    expect(scoreRun(run('app/bug-x', 'compared', [regression(['test'])]), probeOnly)).toMatchObject({ outcome: 'missed', validFindings: 0, invalidFindings: 1 });
    const listed = bugCase([{ kind: 'check-regression', check: 'test' }]);
    expect(scoreRun(run('app/bug-x', 'compared', [regression(['test'])]), listed)).toMatchObject({ outcome: 'caught', invalidFindings: 0 });
    expect(scoreRun(run('app/bug-x', 'compared', [regression(['lint'])]), listed)).toMatchObject({ outcome: 'missed', invalidFindings: 1 });
    const named = bugCase([{ kind: 'check-regression', check: 'test', test: 'median averages the two middle values' }]);
    const failing = (...items: string[]): RunFinding => ({ ...regression(['test']), items });
    expect(scoreRun(run('app/bug-x', 'compared', [failing('test/stats.test.ts::median averages the two middle values')]), named).outcome).toBe('caught');
    expect(scoreRun(run('app/bug-x', 'compared', [failing('test/stats.test.ts::mean averages the values')]), named)).toMatchObject({ outcome: 'missed', invalidFindings: 1 });
    expect(scoreRun(run('app/bug-x', 'compared', [regression(['test'])]), named).outcome).toBe('missed'); // no items listed
    const clean: EvalCase = { id: 'app/clean-x', app: 'app', type: 'clean', description: 'x', expect: { outcome: 'no-finding' } };
    expect(scoreRun(run('app/clean-x', 'compared', [regression(['test'])]), clean).outcome).toBe('false-positive');
  });

  it('recall by stage: probes only, checks only, both and neither, with the shadow run of the probe stage when the checks skipped it', () => {
    const probeFinding = finding('new-failure', http('GET', '/x'));
    const entries: ExpectedFinding[] = [{ kind: 'new-failure', probe: { kind: 'http', method: 'GET', path: '/x' } }, { kind: 'check-regression', check: 'test' }];
    const corpus = {
      version: 'v1',
      cases: ['a', 'b', 'c', 'd'].map((name) => ({ ...bug(`app/bug-${name}`, entries, TAGS()), expect: { outcome: 'finding' as const, findings: entries } })),
    };
    const withChecks = (testRun: CaseRun, over: Partial<CaseRun> = {}): CaseRun => ({ ...testRun, checks: checksRecord(), ...over });
    const results = {
      corpusVersion: 'v1',
      runs: [
        withChecks(run('app/bug-a', 'compared', [probeFinding])), // probes ran and found it
        withChecks(run('app/bug-b', 'compared', [regression(['test'])]), { probeShadow: { status: 'compared', findings: [] } }), // checks only
        withChecks(run('app/bug-c', 'compared', [regression(['test'])]), { probeShadow: { status: 'compared', findings: [probeFinding] } }), // both
        withChecks(run('app/bug-d', 'compared', [])), // neither
      ],
    };
    const scored = score(results, corpus);
    expect(scored.checks?.byStage).toEqual({ probes: ['app/bug-a'], checks: ['app/bug-b'], both: ['app/bug-c'], neither: ['app/bug-d'] });
    const text = formatSummary(scored);
    expect(text).toContain('caught by probes only: 1 (app/bug-a)');
    expect(text).toContain('caught by checks only: 1 (app/bug-b)');
    expect(text).toContain('caught by both: 1 (app/bug-c)');
    expect(text).toContain('caught by neither: 1 (app/bug-d)');
    // both figures, over the same four bugs: with checks (a, b, c are caught) and probe-only (a and c, the probes-only and both bugs)
    expect(scored.recall).toMatchObject({ numerator: 3, denominator: 4, percent: 75 });
    expect(scored.recallProbeOnly).toMatchObject({ numerator: 2, denominator: 4, percent: 50 });
    expect(text).toContain('planted-bug recall, with checks: 3/4 = 75.0 %');
    expect(text).toContain('planted-bug recall, probe-only: 2/4 = 50.0 % (what a project with no tests gets)');
  });

  it('probe-only recall counts a valid probe finding that is not the listed one (alsoValid), never a check-regression, and is null over no bugs', () => {
    const probeEntry: ExpectedFinding = { kind: 'new-failure', probe: { kind: 'http', method: 'GET', path: '/x' } };
    const corpus = {
      version: 'v1',
      cases: [{ ...bug('app/bug-a', [probeEntry], TAGS()), expect: { outcome: 'finding' as const, findings: [probeEntry], alsoValid: 'any' as const } }, { ...bug('app/bug-b', [{ kind: 'check-regression', check: 'test' }], TAGS()) }],
    };
    const other = finding('new-failure', http('GET', '/other'));
    const results = { corpusVersion: 'v1', runs: [run('app/bug-a', 'compared', [other]), run('app/bug-b', 'compared', [regression(['test'])])] };
    const scored = score(results, corpus);
    expect(scored.recall).toMatchObject({ numerator: 1, denominator: 2 }); // only bug-b's expected finding is there; bug-a's is another valid finding
    expect(scored.recallProbeOnly).toMatchObject({ numerator: 1, denominator: 2 }); // bug-a: a valid probe finding; bug-b: only a check-regression
    const none = score({ corpusVersion: 'v1', runs: [] }, { version: 'v1', cases: [] });
    expect(none.recallProbeOnly).toEqual({ numerator: 0, denominator: 0, percent: null });
    expect(formatSummary(none)).toContain('planted-bug recall, probe-only: n/a (0/0)');
  });

  it('checks the signals a case expects, in addition to the findings', () => {
    const testCase = bugCase([{ kind: 'check-regression', check: 'test' }], ['test-script-changed', 'removed-tests']);
    const withBoth = { ...run('app/bug-x', 'compared'), checks: checksRecord({ signals: ['test-script-changed', 'removed-tests', 'newly-skipped'] }) };
    expect(scoreRun(withBoth, testCase)).toMatchObject({ outcome: 'missed', signals: { expected: ['test-script-changed', 'removed-tests'], missing: [] } });
    const withOne = { ...run('app/bug-x', 'compared'), checks: checksRecord({ signals: ['test-script-changed'] }) };
    expect(scoreRun(withOne, testCase).signals?.missing).toEqual(['removed-tests']);
    const without = run('app/bug-x', 'compared');
    expect(scoreRun(without, testCase).signals?.missing).toEqual(['test-script-changed', 'removed-tests']);
  });

  it('summarizes latency, the cache-hit rate, the per-check timings and the signals; absent without a checks record', () => {
    const corpus = { version: 'v1', cases: [bugCase([{ kind: 'check-regression' }], ['newly-skipped']), { id: 'app/clean-y', app: 'app', type: 'clean' as const, description: 'y', expect: { outcome: 'no-finding' as const } }] };
    const results = {
      corpusVersion: 'v1',
      runs: [
        { ...run('app/bug-x', 'compared'), checks: checksRecord({ latencyMs: 2000, signals: ['newly-skipped'] }) },
        { ...run('app/clean-y', 'compared'), checks: checksRecord({ latencyMs: 6000, cache: { hits: 3, needed: 3 } }) },
      ],
    };
    const scored = score(results, corpus);
    expect(scored.checks).toMatchObject({
      runs: 2,
      skipped: 0,
      latencyMs: { median: 4000, max: 6000 },
      cache: { numerator: 5, denominator: 6 },
      signals: { numerator: 1, denominator: 1 },
      missingSignals: [],
    });
    expect(scored.checks?.perCheck.test).toMatchObject({ runs: 2, nextMs: { median: 2000, max: 2000 }, referenceMs: { median: 3000, max: 3000 }, verdicts: { 'same-pass': 2 } });
    const text = formatSummary(scored);
    expect(text).toContain('fast-check latency');
    expect(text).toContain('median 4.0 s, max 6.0 s');
    expect(text).toContain('reference check results served from the cache: 5/6 = 83.3 %');
    expect(text).toContain('expected test-weakening signals reported: 1/1 = 100.0 %');
    expect(formatSummary(score({ corpusVersion: 'v0', runs: [run('app/clean-y', 'compared')] }, corpus))).not.toContain('fast checks:');
    expect(score({ corpusVersion: 'v0', runs: [run('app/clean-y', 'compared')] }, corpus).checks).toBeUndefined();
  });

  it('the case validator takes check-regression entries and expect.signals, and rejects the wrong ones', () => {
    const base = {
      id: 'app/bug-x',
      app: 'app',
      type: 'bug',
      description: 'd',
      expect: { outcome: 'finding', findings: [{ kind: 'check-regression', check: 'test' }], signals: ['test-script-changed'] },
      tags: TAGS(),
    };
    expect(validateCase(base).expect.signals).toEqual(['test-script-changed']);
    expect(() => validateCase({ ...base, expect: { ...base.expect, signals: ['made-up'] } })).toThrow(CaseValidationError);
    expect(() => validateCase({ ...base, expect: { ...base.expect, signals: [] } })).toThrow(CaseValidationError);
    expect(() => validateCase({ ...base, expect: { ...base.expect, signals: ['removed-tests', 'removed-tests'] } })).toThrow(/duplicate/);
    expect(() => validateCase({ ...base, expect: { outcome: 'finding', findings: [{ kind: 'check-regression', probe: { kind: 'http', method: 'GET', path: '/x' } }] } })).toThrow(/no probe/);
    expect(() => validateCase({ ...base, expect: { outcome: 'finding', findings: [{ kind: 'check-regression', check: 'deploy' }] } })).toThrow(/check must be one of/);
    expect(validateCase({ ...base, expect: { outcome: 'finding', findings: [{ kind: 'check-regression', check: 'test', test: 'median works' }] } }).expect.findings?.[0]?.test).toBe('median works');
    expect(() => validateCase({ ...base, expect: { outcome: 'finding', findings: [{ kind: 'check-regression', check: 'lint', test: 'x' }] } })).toThrow(/"test" only goes with/);
    expect(() => validateCase({ ...base, expect: { outcome: 'finding', findings: [{ kind: 'check-regression', test: 'x' }] } })).toThrow(/"test" only goes with/);
    expect(() => validateCase({ ...base, expect: { outcome: 'finding', findings: [{ kind: 'check-regression', check: 'test', test: '' }] } })).toThrow(/non-empty/);
    expect(() => validateCase({ ...base, expect: { outcome: 'finding', findings: [{ kind: 'any', check: 'test', probe: { kind: 'http', method: 'GET', path: '/x' } }] } })).toThrow(/only goes with/);
    const clean = { id: 'app/clean-x', app: 'app', type: 'clean', description: 'd', expect: { outcome: 'no-finding', signals: ['newly-skipped'] } };
    expect(validateCase(clean).expect.signals).toEqual(['newly-skipped']);
  });
});

describe('dependency-change cases: expect.outcome could-not-verify and expect.checks (Task 7d)', () => {
  const record = (status: string): NonNullable<CaseRun['checks']> => ({ status, latencyMs: 100, cache: { hits: 1, needed: 1 }, perCheck: [], signals: [] });
  const withChecks = (id: string, status: CaseRun['status'], checksStatus: string, findings: RunFinding[] = []): CaseRun => ({ ...run(id, status, findings), checks: record(checksStatus) });
  const installed: EvalCase = { id: 'app/clean-installed', app: 'app', type: 'clean', description: 'x', dependencyChange: 'installed', expect: { outcome: 'could-not-verify', checks: { status: 'ran' } } };
  const notInstalled: EvalCase = { id: 'app/clean-not-installed', app: 'app', type: 'clean', description: 'x', dependencyChange: 'not-installed', expect: { outcome: 'could-not-verify', checks: { status: 'could-not-verify' } } };
  const bugCase: EvalCase = { ...bug('app/bug-dep', [{ kind: 'check-regression', check: 'test' }], TAGS()), dependencyChange: 'installed', expect: { outcome: 'finding', findings: [{ kind: 'check-regression', check: 'test' }], checks: { status: 'ran' } } };
  const corpus = { version: 'v1', cases: [installed, notInstalled, bugCase] };
  const regression: RunFinding = { kind: 'check-regression', checks: ['test'], summary: 'test now fails' };

  it('the validator reads the new expectation fields, and rejects the wrong ones', () => {
    const base = { id: 'app/clean-x', app: 'app', type: 'clean', description: 'x', expect: { outcome: 'could-not-verify', checks: { status: 'ran' } } };
    expect(validateCase(base).expect).toEqual({ outcome: 'could-not-verify', checks: { status: 'ran' } });
    expect(() => validateCase({ ...base, expect: { outcome: 'could-not-verify' } })).toThrow(/needs expect.checks/);
    expect(() => validateCase({ ...base, expect: { outcome: 'could-not-verify', checks: { status: 'maybe' } } })).toThrow(/checks.status must be/);
    expect(() => validateCase({ ...base, expect: { outcome: 'could-not-verify', checks: { status: 'ran', extra: 1 } } })).toThrow(/unknown field/);
    expect(() => validateCase({ ...base, expect: { outcome: 'could-not-verify', checks: 'ran' } })).toThrow(/must be an object/);
    expect(validateCase({ ...base, expect: { outcome: 'no-finding', checks: { status: 'skipped' } } }).expect.checks).toEqual({ status: 'skipped' });
    expect(() =>
      validateCase({ id: 'app/bug-x', app: 'app', type: 'bug', description: 'x', expect: { outcome: 'could-not-verify', checks: { status: 'ran' } }, tags: TAGS() }),
    ).toThrow(/a bug must have expect.outcome "finding"/);
  });

  it('runs that are as expected have no mismatch, and the checks-only line counts them', () => {
    const scored = score(
      { corpusVersion: 'v1', runs: [withChecks('app/clean-installed', 'could-not-verify', 'ran'), withChecks('app/clean-not-installed', 'could-not-verify', 'could-not-verify'), withChecks('app/bug-dep', 'compared', 'ran', [regression])] },
      corpus,
    );
    expect(scored.expectationMismatches).toEqual([]);
    expect(scored.runScores.map((entry) => entry.outcome)).toEqual(['could-not-verify', 'could-not-verify', 'caught']);
    // the clean run whose checks ran counts; the one whose checks could not verify does not; the bug caught by its checks is `caught`, with the inspection `compared`
    expect(scored.checks?.checksOnlyVerifications).toEqual({ count: 1, caseIds: ['app/clean-installed'] });
    const text = formatSummary(scored);
    expect(text).toContain('checks-only verifications (app behaviour not checked: dependencies changed; fast checks ran): 1 (app/clean-installed)');
    expect(text).not.toContain('expectation mismatches');
  });

  it('reports a mismatch when the checks did not run, when there is a finding, or when the inspection completed', () => {
    const scored = score(
      {
        corpusVersion: 'v1',
        runs: [
          withChecks('app/clean-installed', 'could-not-verify', 'could-not-verify'), // the checks did not run
          withChecks('app/clean-not-installed', 'could-not-verify', 'could-not-verify', [regression]), // a finding
          { ...withChecks('app/clean-installed', 'compared', 'ran'), repeat: 2 }, // the inspection completed
          withChecks('app/bug-dep', 'compared', 'could-not-verify'),
        ],
      },
      corpus,
    );
    expect(scored.expectationMismatches).toEqual([
      { caseId: 'app/clean-installed', repeat: 1, problems: ['expected the fast checks to be ran, got could-not-verify'] },
      { caseId: 'app/clean-not-installed', repeat: 1, problems: ['expected no findings, got 1'] },
      { caseId: 'app/clean-installed', repeat: 2, problems: ['expected the inspection to be could-not-verify, got compared'] },
      { caseId: 'app/bug-dep', repeat: 1, problems: ['expected the fast checks to be ran, got could-not-verify'] },
    ]);
    const text = formatSummary(scored);
    expect(text).toContain('expectation mismatches');
    expect(text).toContain('app/clean-installed #1: expected the fast checks to be ran, got could-not-verify');
    expect(text).toContain('app/clean-not-installed #1: expected no findings, got 1');
    expect(text).toContain('checks-only verifications (app behaviour not checked: dependencies changed; fast checks ran): 0\n');
  });

  it('a run with the fast checks off (no checks section) is only compared on status and findings', () => {
    const scored = score({ corpusVersion: 'v1', runs: [run('app/clean-installed', 'could-not-verify'), run('app/bug-dep', 'compared', [regression])] }, corpus);
    expect(scored.expectationMismatches).toEqual([]);
    expect(scored.checks).toBeUndefined();
    expect(formatSummary(scored)).not.toContain('checks-only verifications');
  });

  it('the JSON carries checks.checksOnlyVerifications and expectationMismatches', () => {
    const scored = score({ corpusVersion: 'v1', runs: [withChecks('app/clean-installed', 'could-not-verify', 'ran')] }, corpus);
    const json = JSON.parse(JSON.stringify(scored)) as { checks: { checksOnlyVerifications: unknown }; expectationMismatches: unknown };
    expect(json.checks.checksOnlyVerifications).toEqual({ count: 1, caseIds: ['app/clean-installed'] });
    expect(json.expectationMismatches).toEqual([]);
  });
});
