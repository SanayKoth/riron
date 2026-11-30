import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { diffProject, discoverTargets, exitCodeFor, generateProbes, pickFreePort } from '../../src/index.js';
import type { DifferentialResult, Probe, Report } from '../../src/index.js';
import { expectRepoUntouched } from '../helpers/fingerprint.js';
import { commitAll, createRepo, makeTempDir, writeRepoFile } from '../helpers/git.js';
import { CLI_JS, SERVER_JS, fixtureRecipe as recipe, makeFixture } from '../helpers/probe-fixture.js';
import { pidAlive, portIsFree } from '../helpers/run.js';

const WHERE_PROBE: Probe = { id: 'file:where', kind: 'cli', source: 'file', command: { bin: 'fixture-cli', args: ['where'] } };

async function diff(repo: string, home: string, options: { probes?: Probe[]; concurrency?: number } = {}): Promise<DifferentialResult> {
  return expectRepoUntouched(repo, () => diffProject({ home, projectRoot: repo, recipe, ...options }));
}

/** Nothing the report says was started is still alive, listening, or left in the home. */
async function expectCleanedUp(report: Report, home: string): Promise<void> {
  for (const run of report.runs) {
    if (run.pid > 0) expect(pidAlive(run.pid), `${run.name} pid ${run.pid}`).toBe(false);
    expect(await portIsFree(run.port), `${run.name} port ${run.port}`).toBe(true);
  }
  expect(existsSync(join(home, 'runs')) ? readdirSync(join(home, 'runs')) : []).toEqual([]);
}

const verdictsByLabel = (report: Report): Record<string, string> =>
  Object.fromEntries(
    report.results.map((r) => [r.probe.kind === 'http' ? `${r.probe.request.method} ${r.probe.request.path}` : [r.probe.command.bin, ...r.probe.command.args].join(' '), r.verdict]),
  );

describe('differential run on a real git repo', () => {
  it('learns noise, finds the planted regression and reports changes without calling them findings', async () => {
    const repo = makeFixture();
    // The working-tree version: /todos drops an item, /health breaks, --version changes.
    writeRepoFile(repo, 'server.js', SERVER_JS.replace("items: ['a', 'b', 'c']", "items: ['a', 'b']").replace('send(res, 200, { ok: true })', 'send(res, 500, { ok: false })'));
    writeRepoFile(repo, 'cli.js', CLI_JS.replace("'1.0.0'", "'2.0.0'"));
    const home = makeTempDir('riron-home-');
    const probes = [...generateProbes(discoverTargets(repo)).probes, WHERE_PROBE];

    const result = await diff(repo, home, { probes });
    const { report } = result;

    expect(report.status).toBe('compared');
    const verdicts = verdictsByLabel(report);
    expect(verdicts).toEqual({
      'GET /health': 'new-failure',
      'GET /redirect': 'same',
      'GET /todos': 'changed',
      'GET /users': 'same',
      'GET /users/:id': 'same',
      'GET /riron-probe-not-found': 'same',
      'fixture-cli --help': 'same',
      'fixture-cli --version': 'changed',
      'fixture-cli where': 'same',
    });

    // noise: requestId is learned as noise and is not a difference; generatedAt is normalized
    const todos = report.results.find((r) => r.probeId.startsWith('http:GET:/todos:'));
    expect(todos?.details.differences?.map((d) => d.field)).toEqual(['json:$.items']);
    expect(todos?.details.differences?.[0]).toMatchObject({ reference: '["a","b","c"]', next: '["a","b"]' });
    const noisyPaths = report.noiseSummary.noise.flatMap((n) => n.noisyPaths);
    expect(noisyPaths).toEqual(['$.requestId']);
    expect(JSON.stringify(report.results)).not.toContain('generatedAt');

    // findings: only the 5xx; changed results are not findings
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({ kind: 'new-failure', label: 'suspected', evidenceLevel: 'differential probe', probe: { request: { path: '/health' } } });
    expect(exitCodeFor(report)).toBe(1);

    // params: bound to the real id, identically in all three runs
    expect(report.bindings).toEqual([expect.objectContaining({ param: 'id', value: 'u-7', from: expect.stringContaining('http:GET:/users:') })]);
    const observed = (run: string): { probeId: string; path?: string; status?: number }[] =>
      JSON.parse(readFileSync(join(result.dir, 'observations', `${run}.json`), 'utf8'));
    const userPath = (run: string) => observed(run).find((o) => o.probeId.includes('/users/:id'))?.path;
    expect(userPath('reference-a')).toBe('/users/u-7');
    expect(userPath('reference-b')).toBe('/users/u-7');
    expect(userPath('new')).toBe('/users/u-7');
    expect(observed('new').find((o) => o.probeId.includes('/users/:id'))?.status).toBe(200);

    // coverage
    const tally: Record<string, number> = {};
    for (const r of report.results) tally[r.verdict] = (tally[r.verdict] ?? 0) + 1;
    expect(report.coverage).toEqual({ probes: report.results.length, byVerdict: tally, referenceNotFound: 0 });
    expect(report.coverage.byVerdict).toEqual({ same: 6, changed: 2, 'new-failure': 1 });

    // timing
    expect(report.timing.runs.map((t) => t.name)).toEqual(['reference-a', 'reference-b', 'new']);
    for (const t of report.timing.runs) {
      expect(t.startMs).toBeGreaterThan(0);
      expect(t.probeMs).toBeGreaterThan(0);
      expect(t.totalMs).toBeGreaterThanOrEqual(t.startMs + t.probeMs);
    }
    expect(report.timing.totalMs).toBeGreaterThanOrEqual(report.timing.runs.reduce((sum, t) => sum + t.totalMs, 0));

    // files, processes, the project
    expect(result.reportPath.startsWith(join(home, 'inspections'))).toBe(true);
    expect(JSON.parse(readFileSync(result.reportPath, 'utf8')).status).toBe('compared');
    expect(existsSync(join(result.dir, 'probes.json'))).toBe(true);
    expect(report.reference.rev).toBe('HEAD');
    await expectCleanedUp(report, home);
  });

  it('discovers routes and bins itself; a changed-but-healthy response alone gives no findings and exit 0', async () => {
    const repo = makeFixture();
    writeRepoFile(repo, 'cli.js', CLI_JS.replace("'1.0.0'", "'1.1.0'"));
    const home = makeTempDir('riron-home-');

    const { report } = await diff(repo, home, { concurrency: 2 });

    expect(report.status).toBe('compared');
    expect(report.discovery).toEqual({ routes: 5, pages: 0, bins: 1 });
    expect(verdictsByLabel(report)['fixture-cli --version']).toBe('changed');
    expect(report.coverage.byVerdict).toEqual({ same: 7, changed: 1 });
    expect(report.findings).toEqual([]);
    expect(exitCodeFor(report)).toBe(0);
    await expectCleanedUp(report, home);
  });

  it('reports new-version-fails-to-start as a finding when the new version crashes on start', async () => {
    const repo = makeFixture();
    writeRepoFile(repo, 'server.js', `throw new Error('planted crash');\n${SERVER_JS}`);
    const home = makeTempDir('riron-home-');

    const { report } = await diff(repo, home);

    expect(report.status).toBe('new-version-fails-to-start');
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({ kind: 'new-version-fails-to-start', label: 'suspected', evidenceLevel: 'differential probe' });
    expect(report.findings[0]?.evidence).toMatchObject({ status: 'exited', referenceStarted: true });
    expect(String(report.findings[0]?.evidence.logTail)).toContain('planted crash');
    expect(exitCodeFor(report)).toBe(1);
    expect(report.runs.map((r) => [r.name, r.status])).toEqual([['reference-a', 'ready'], ['reference-b', 'ready'], ['new', 'exited']]);
    await expectCleanedUp(report, home);
  });

  it('shows the first error line of a planted throw, even when the app logs more than 50 lines after it', async () => {
    const repo = makeFixture();
    const guarded = SERVER_JS.replace(
      'return route.handler(req, res, params);',
      "try { return route.handler(req, res, params); } catch (e) { console.error(e.stack); return send(res, 500, { error: 'boom' }); }",
    ).replace(
      'const USERS =',
      `app.get('/boom', () => { throw new Error('planted regression'); });
app.get('/boom-late', () => {
  try { throw new Error('planted late regression'); } catch (e) { console.error(e.stack); }
  for (let i = 0; i < 80; i++) console.log('noise line ' + i);
  throw new Error('final');
});
const USERS =`,
    );
    writeRepoFile(repo, 'server.js', guarded);
    const home = makeTempDir('riron-home-');
    const probes: Probe[] = ['/boom', '/boom-late'].map((path) => ({ id: `file:${path}`, kind: 'http', source: 'file', request: { method: 'GET', path } }));

    const { report } = await diff(repo, home, { probes });

    expect(report.status).toBe('compared');
    expect(report.findings.map((f) => f.probeId)).toEqual(['file:/boom', 'file:/boom-late']);
    const [boom, late] = report.findings;
    expect(String(boom?.evidence.firstErrorLine)).toContain('planted regression');
    expect(String(late?.evidence.firstErrorLine)).toContain('planted late regression');
    expect(String(late?.evidence.firstErrorLine)).not.toContain('final');
    // the error line was before the last 50 log lines, which therefore do not show it
    expect((late?.evidence.log as string[]).length).toBe(50);
    expect((late?.evidence.log as string[]).join('\n')).not.toContain('planted late regression');
    await expectCleanedUp(report, home);
  });

  it('puts the first error line of a start failure in the evidence', async () => {
    const repo = makeFixture();
    writeRepoFile(repo, 'server.js', `throw new Error('planted start failure');\n${SERVER_JS}`);
    const home = makeTempDir('riron-home-');

    const { report } = await diff(repo, home);

    expect(report.status).toBe('new-version-fails-to-start');
    expect(String(report.findings[0]?.evidence.firstErrorLine)).toBe('Error: planted start failure');
    await expectCleanedUp(report, home);
  });

  it('is could-not-verify, with the port-check reason, when the reference hard-codes its port', async () => {
    const hardPort = await pickFreePort();
    const repo = createRepo();
    writeRepoFile(repo, '.gitignore', 'node_modules/\n');
    writeRepoFile(repo, 'package.json', '{"name":"hard"}');
    const hard = (text: string) =>
      `require('http').createServer((q, r) => r.end('${text}')).listen(${hardPort}, '127.0.0.1', () => console.log('listening on ${hardPort}'));\n`;
    writeRepoFile(repo, 'server.js', hard('one'));
    commitAll(repo, 'init');
    writeRepoFile(repo, 'node_modules/fake-mod/index.js', '1');
    writeRepoFile(repo, 'server.js', hard('two'));
    const home = makeTempDir('riron-home-');

    const { report } = await diff(repo, home);

    expect(report.status).toBe('could-not-verify');
    expect(report.reason).toContain(`the app listens on port ${hardPort}, not the assigned port`);
    expect(report.findings).toEqual([]);
    expect(report.runs.map((r) => r.name)).toEqual(['reference-a']); // nothing else was started
    expect(exitCodeFor(report)).toBe(2);
    expect(await portIsFree(hardPort)).toBe(true);
    await expectCleanedUp(report, home);
  });

  it('is could-not-verify, with no app started, when dependencies differ', async () => {
    const repo = makeFixture();
    writeRepoFile(repo, 'package.json', '{"name":"fixture-app","version":"1.0.0","bin":{"fixture-cli":"cli.js"},"dependencies":{"left-pad":"1.3.0"}}');
    const home = makeTempDir('riron-home-');

    const { report } = await diff(repo, home);

    expect(report.status).toBe('could-not-verify');
    expect(report.reason).toBe('dependencies changed; installs are not run yet');
    expect(report.warnings.join('\n')).toContain('package.json dependencies');
    expect(report.findings).toEqual([]);
    expect(report.results).toEqual([]);
    expect(report.runs).toEqual([]);
    expect(report.timing.runs).toEqual([]);
    expect(exitCodeFor(report)).toBe(2);
    expect(existsSync(join(home, 'runs'))).toBe(false);
  });
});
