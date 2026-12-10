import { describe, expect, it } from 'vitest';
import { compareRun, learnNoise, normalize, replaceVolatile } from '../../src/probe/compare.js';
import type { RestartSegment, RunData } from '../../src/probe/compare.js';
import type { Observation, RunIdentity } from '../../src/probe/run.js';

const identity = (n: number): RunIdentity => ({
  runDir: `/home/riron/runs/2026112${n}T000000Z-aaaaaaa${n}`,
  appRoot: `/home/riron/runs/2026112${n}T000000Z-aaaaaaa${n}/app`,
  port: 40000 + n,
});

function httpObs(partial: Partial<Observation> = {}): Observation {
  return { probeId: 'p', kind: 'http', method: 'GET', path: '/x', durationMs: 1, log: [], status: 200, headers: { 'content-type': 'application/json' }, ...partial };
}
function jsonObs(json: unknown, partial: Partial<Observation> = {}): Observation {
  return httpObs({ json, body: JSON.stringify(json), ...partial });
}
function cliObs(partial: Partial<Observation> = {}): Observation {
  return { probeId: 'p', kind: 'cli', durationMs: 1, log: [], exitCode: 0, signal: null, stdout: '', stderr: '', ...partial };
}
const run = (n: number, ...observations: Observation[]): RunData => ({ run: identity(n), observations });
function verdictOf(a: Observation, b: Observation, n: Observation, options = {}) {
  return compareRun(run(1, a), run(2, b), run(3, n), options).results[0] as ReturnType<typeof compareRun>['results'][number];
}

describe('volatile tokens', () => {
  it('replaces timestamps, dates, UUIDs, long hex/base64url tokens with digits and epoch ms', () => {
    expect(replaceVolatile('at 2026-11-29T17:30:00.123Z and 2026-11-29 17:30:00+02:00')).toBe('at <timestamp> and <timestamp>');
    expect(replaceVolatile('Date: Sun, 29 Nov 2026 17:30:00 GMT')).toBe('Date: <date>');
    expect(replaceVolatile('id 123e4567-e89b-12d3-a456-426614174000.')).toBe('id <uuid>.');
    expect(replaceVolatile('t=a1b2c3d4e5f6a7b8c9d0e1f2a3b4 end')).toBe('t=<token> end');
    expect(replaceVolatile('jwt: eyJhbGciOiJIUzI1NiIs_x-9Zq0aBcDeFgH')).toBe('jwt: <token>');
    expect(replaceVolatile('ms 1732900000000 and 12345')).toBe('ms <epoch-ms> and 12345');
  });

  it('never replaces a long plain word or a long identifier with no digit', () => {
    expect(replaceVolatile('internationalizationlocalization')).toBe('internationalizationlocalization');
    expect(replaceVolatile('thisIsAVeryLongIdentifierName')).toBe('thisIsAVeryLongIdentifierName');
    expect(replaceVolatile('1234567890123456789012345678')).toBe('1234567890123456789012345678'); // digits only
  });
});

describe('normalize: run-specific values', () => {
  it('replaces the run folders (longest first, and their realpath forms) and the origin, not a bare port', () => {
    const run1: RunIdentity = { ...identity(1), realRunDir: '/private/home/riron/runs/R', realAppRoot: '/private/home/riron/runs/R/app' };
    const text = `file ${run1.appRoot}/server.js, ${run1.realAppRoot}/x, dir ${run1.runDir}, at http://127.0.0.1:40001/next, localhost:40001 [::1]:40001 port 40001 other 127.0.0.1:400011`;
    const out = normalize(cliObs({ stdout: text, stderr: text }), run1);
    expect(out.stdout).toBe('file <rundir>/server.js, <rundir>/x, dir <rundir>, at <origin>/next, <origin> <origin> port 40001 other 127.0.0.1:400011');
    expect(out.stderr).toBe(out.stdout);
  });

  it('also normalizes JSON strings, the location header and log lines', () => {
    const r = identity(1);
    const out = normalize(
      jsonObs({ url: `http://127.0.0.1:${r.port}/a`, at: '2026-11-29T00:00:00Z', n: 1732900000000 }, { headers: { 'content-type': 'application/json', location: `http://127.0.0.1:${r.port}/todos` }, log: [`listening ${r.appRoot}`] }),
      r,
    );
    expect(out.json).toEqual({ url: '<origin>/a', at: '<timestamp>', n: '<epoch-ms>' });
    expect(out.headers?.location).toBe('<origin>/todos');
    expect(out.log).toEqual(['listening <rundir>']);
  });
});

describe('noise learned from the reference runs', () => {
  it('a JSON field that differs between reference runs is noisy and ignored', () => {
    const a = jsonObs({ items: [1, 2], requestId: 'r-abc', stamp: '2026-11-29T10:00:00Z' });
    const b = jsonObs({ items: [1, 2], requestId: 'r-xyz', stamp: '2026-11-29T10:00:05Z' });
    const noise = learnNoise(normalize(a, identity(1)), normalize(b, identity(2)));
    expect(noise.noisyPaths).toEqual(['$.requestId']); // the timestamp was normalized, so it is not even noise
    const next = jsonObs({ items: [1, 2], requestId: 'r-new', stamp: '2026-11-29T11:00:00Z' });
    expect(verdictOf(a, b, next).verdict).toBe('same');
    const changed = verdictOf(a, b, jsonObs({ items: [1], requestId: 'r-new', stamp: 'x' }));
    expect(changed.verdict).toBe('changed');
    expect(changed.details.differences?.map((d) => d.field).sort()).toEqual(['json:$.items', 'json:$.stamp']);
  });

  it('a reordered array with the same items is unordered and not a difference', () => {
    const a = jsonObs({ list: [{ id: 1 }, { id: 2 }, { id: 3 }] });
    const b = jsonObs({ list: [{ id: 3 }, { id: 1 }, { id: 2 }] });
    expect(learnNoise(a, b)).toMatchObject({ unorderedPaths: ['$.list'], noisyPaths: [] });
    expect(verdictOf(a, b, jsonObs({ list: [{ id: 2 }, { id: 3 }, { id: 1 }] })).verdict).toBe('same');
    const lost = verdictOf(a, b, jsonObs({ list: [{ id: 2 }, { id: 3 }, { id: 9 }] }));
    expect(lost.verdict).toBe('changed');
    expect(lost.details.differences?.[0]?.field).toBe('json:$.list');
  });

  it('a text body that differs between reference runs falls back to status-only', () => {
    const text = (body: string, status = 200) => httpObs({ headers: { 'content-type': 'text/html' }, body, status });
    expect(learnNoise(text('hello 1'), text('hello 2')).fields).toEqual(['body']);
    expect(verdictOf(text('hello 1'), text('hello 2'), text('something else')).verdict).toBe('same');
    expect(verdictOf(text('hello 1'), text('hello 2'), text('x', 404)).details.differences?.map((d) => d.field)).toEqual(['status']);
  });

  it('treats \\r\\n and \\n as equal in text', () => {
    const t = (body: string) => httpObs({ headers: { 'content-type': 'text/plain' }, body });
    expect(verdictOf(t('a\nb'), t('a\nb'), t('a\r\nb')).verdict).toBe('same');
  });
});

describe('run-specific values are not noise', () => {
  it('a CLI printing its own path is the same across runs, and a real change elsewhere is still found', () => {
    const out = (n: number, extra = '') => cliObs({ stdout: `${identity(n).appRoot}/cli.js${extra}\nv1\n` });
    expect(verdictOf(out(1), out(2), out(3)).verdict).toBe('same');
    const result = verdictOf(out(1), out(2), cliObs({ stdout: `${identity(3).appRoot}/cli.js\nv2\n` }));
    expect(result.verdict).toBe('changed');
    expect(result.details.differences?.map((d) => d.field)).toEqual(['stdout']);
  });

  it('an absolute URL in the body and a Location header (with the origin) is the same across runs', () => {
    const page = (n: number, tail = 'ok') =>
      jsonObs({ next: `http://127.0.0.1:${identity(n).port}/next`, state: tail }, { status: 302, headers: { 'content-type': 'application/json', location: `http://127.0.0.1:${identity(n).port}/next` } });
    expect(verdictOf(page(1), page(2), page(3)).verdict).toBe('same');
    const changed = verdictOf(page(1), page(2), page(3, 'broken'));
    expect(changed.verdict).toBe('changed');
    expect(changed.details.differences?.map((d) => d.field)).toEqual(['json:$.state']);
  });
});

describe('verdicts', () => {
  const ok = () => jsonObs({ a: 1 });
  it('same', () => expect(verdictOf(ok(), ok(), ok()).verdict).toBe('same'));
  it('changed, with truncated values', () => {
    const big = 'y'.repeat(500);
    const r = verdictOf(ok(), ok(), jsonObs({ a: big }));
    expect(r.verdict).toBe('changed');
    expect(r.details.differences?.[0]?.next.length).toBeLessThanOrEqual(203);
    expect(r.details.differences?.[0]).toMatchObject({ field: 'json:$.a', reference: '1' });
  });
  it('new-failure: 5xx, timeout, connection error, app-ended, non-zero exit, signal', () => {
    for (const bad of [httpObs({ status: 500 }), httpObs({ status: undefined, error: 'timeout' }), httpObs({ status: undefined, error: 'connection' }), httpObs({ status: undefined, error: 'app-ended' })]) {
      expect(verdictOf(ok(), ok(), bad).verdict).toBe('new-failure');
    }
    expect(verdictOf(cliObs(), cliObs(), cliObs({ exitCode: 1 })).verdict).toBe('new-failure');
    expect(verdictOf(cliObs(), cliObs(), cliObs({ exitCode: null, signal: 'SIGSEGV' })).verdict).toBe('new-failure');
    expect(verdictOf(cliObs(), cliObs(), cliObs({ exitCode: null, signal: 'SIGTERM', error: 'timeout' })).verdict).toBe('new-failure');
    expect(verdictOf(ok(), ok(), httpObs({ status: 500, log: ['boom'] })).details).toMatchObject({ log: ['boom'], evidence: expect.stringContaining('status 500') });
  });
  it('fixed-or-changed-failure', () => expect(verdictOf(httpObs({ status: 500 }), httpObs({ status: 500 }), ok()).verdict).toBe('fixed-or-changed-failure'));
  it('existing-failure', () => {
    expect(verdictOf(httpObs({ status: 500 }), httpObs({ status: 500 }), httpObs({ status: 500 })).verdict).toBe('existing-failure');
    expect(verdictOf(cliObs({ exitCode: 2 }), cliObs({ exitCode: 2 }), cliObs({ exitCode: 2 })).verdict).toBe('existing-failure');
  });
  it('a different failure is changed', () => expect(verdictOf(httpObs({ status: 500 }), httpObs({ status: 500 }), httpObs({ status: 503 })).verdict).toBe('changed'));
  it('noisy: the reference runs disagree on the status', () => {
    expect(verdictOf(httpObs({ status: 200 }), httpObs({ status: 500 }), httpObs({ status: 200 })).verdict).toBe('noisy');
    expect(verdictOf(cliObs({ exitCode: 0 }), cliObs({ exitCode: 1 }), cliObs()).verdict).toBe('noisy');
  });
  it('only-in-new and only-in-reference, by origin', () => {
    const notFound = httpObs({ status: 404 });
    expect(verdictOf(notFound, notFound, ok(), { origins: { p: 'new' } }).verdict).toBe('only-in-new');
    expect(verdictOf(ok(), ok(), notFound, { origins: { p: 'reference' } }).verdict).toBe('only-in-reference');
    expect(verdictOf(ok(), ok(), ok(), { origins: { p: 'both' } }).verdict).toBe('same');
    // a failing new route is still a new failure
    expect(verdictOf(notFound, notFound, httpObs({ status: 500 }), { origins: { p: 'new' } }).verdict).toBe('new-failure');
  });
  it('never compares durations', () => expect(verdictOf(ok(), ok(), { ...ok(), durationMs: 9999 }).verdict).toBe('same'));
});

describe('volatile tokens: only random-looking long runs are masked', () => {
  it('leaves readable slugs and all-lowercase ids alone', () => {
    for (const text of ['my-first-blog-post-2024-final', 'release-notes-2026-11-30-v2', 'clh3am8xk0000qwer1234abcd']) {
      expect(replaceVolatile(`id ${text} end`)).toBe(`id ${text} end`);
    }
  });

  it('masks pure hex ids in lowercase and uppercase', () => {
    expect(replaceVolatile('sha 5d41402abc4b2a76b9719d911017c592 end')).toBe('sha <token> end');
    expect(replaceVolatile('sha 5D41402ABC4B2A76B9719D911017C592 end')).toBe('sha <token> end');
  });

  it('masks mixed-case base64url tokens and every long JWT segment', () => {
    expect(replaceVolatile('id V1StGXR8_Z5jdHi6B-myT2kLq end')).toBe('id <token> end');
    expect(replaceVolatile('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9')).toBe('<token>');
    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    expect(replaceVolatile(`Bearer ${jwt}`)).toBe('Bearer <token>.<token>.<token>');
  });

  it('keeps a hex-looking run that has no digit or no hex letter', () => {
    expect(replaceVolatile('abcdefabcdefabcdefabcdefabcdef')).toBe('abcdefabcdefabcdefabcdefabcdef');
  });
});

describe('first error line in evidence', () => {
  const ok = (partial: Partial<Observation> = {}): Observation => jsonObs({ a: 1 }, partial);
  const failing = (log: string[], firstErrorLine?: string): Observation =>
    httpObs({ status: 500, log, ...(firstErrorLine === undefined ? {} : { firstErrorLine }) });

  it('is normalized like the log lines', () => {
    const r = identity(1);
    const out = normalize(httpObs({ firstErrorLine: `Error: cannot open ${r.appRoot}/data.json for token a1b2c3d4e5f6a7b8c9d0e1f2a3b4` }), r);
    expect(out.firstErrorLine).toBe('Error: cannot open <rundir>/data.json for token <token>');
  });

  it('is carried in the details of a new-failure, next to the log', () => {
    const result = verdictOf(ok(), ok(), failing(['Error: planted regression', '    at f (x.js:1:1)'], 'Error: planted regression'));
    expect(result.verdict).toBe('new-failure');
    expect(result.details.firstErrorLine).toBe('Error: planted regression');
    expect(result.details.log).toEqual(['Error: planted regression', '    at f (x.js:1:1)']);
  });

  it('is absent when the observation has none, and never changes a verdict', () => {
    expect('firstErrorLine' in verdictOf(ok(), ok(), failing([])).details).toBe(false);
    expect(verdictOf(ok(), ok(), ok({ firstErrorLine: 'Error: x' })).verdict).toBe('same');
  });
});

describe('not-run and the comparison after a restart', () => {
  const obs = (probeId: string, partial: Partial<Observation> = {}): Observation => httpObs({ probeId, path: `/${probeId}`, ...partial });
  const crashed = (probeId: string): Observation => httpObs({ probeId, status: undefined, error: 'connection', errorMessage: 'UND_ERR_SOCKET', appEnded: true });
  const verdictsOf = (results: ReturnType<typeof compareRun>['results']) => Object.fromEntries(results.map((r) => [r.probeId, r.verdict]));

  it('gives not-run, with the reason, to a probe listed as not run; it is not a failure and not a difference', () => {
    const list = [obs('a'), obs('b'), obs('c')];
    const { results } = compareRun(run(1, ...list), run(2, ...list), run(3, obs('a'), crashed('b')), { notRun: { c: 'app ended' } });
    expect(verdictsOf(results)).toEqual({ a: 'same', b: 'new-failure', c: 'not-run' });
    expect(results[2]?.details).toEqual({ note: 'app ended' });
  });

  it('compares a probe after a restart with the restarted reference, not with reference run A; noise still comes from A and B', () => {
    const a = [jsonObs({ items: ['x'], at: 1 }, { probeId: 'list', path: '/list' })];
    const b = [jsonObs({ items: ['x'], at: 2 }, { probeId: 'list', path: '/list' })];
    // run A carried state the restarted apps do not have
    const restarted: RestartSegment = {
      reference: run(4, jsonObs({ items: [], at: 3 }, { probeId: 'list', path: '/list' })),
      next: run(5, jsonObs({ items: [], at: 9 }, { probeId: 'list', path: '/list' })),
    };
    const withRestart = compareRun(run(1, ...a), run(2, ...b), run(3), { restarts: [restarted] }).results;
    expect(verdictsOf(withRestart)).toEqual({ list: 'same' }); // `at` is noise (A vs B); the lost item is seen on both sides
    // without the restarted reference the same observation differs from run A
    const plain = compareRun(run(1, ...a), run(2, ...b), run(3, ...restarted.next.observations)).results;
    expect(plain[0]?.verdict).toBe('changed');
  });

  it('a crash after a restart is a finding against the restarted reference', () => {
    const restarted: RestartSegment = { reference: run(4, obs('b')), next: run(5, crashed('b')) };
    const { results } = compareRun(run(1, obs('a'), obs('b')), run(2, obs('a'), obs('b')), run(3, obs('a')), { restarts: [restarted] });
    expect(verdictsOf(results)).toEqual({ a: 'same', b: 'new-failure' });
  });
});
