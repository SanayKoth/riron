import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CHECKS_DIR } from '../../src/checks/cache.js';
import { diffProject } from '../../src/diff/index.js';
import { activeLeaseHeartbeats } from '../../src/snapshot/index.js';
import type { DiffProjectOptions } from '../../src/diff/index.js';
import type { Recipe } from '../../src/run/index.js';
import { formatChecks } from '../../src/checks/format.js';
import { REFERENCE_NEVER_CHECKED_NOTE, REFERENCE_NOT_CACHED_REASON, REVERIFY_NEEDS_REFERENCE_REASON } from '../../src/checks/run.js';
import { projectFolderName } from '../../src/watch/index.js';
import { commitAll, git, makeTempDir, writeRepoFile } from '../helpers/git.js';
import { listDirFull } from '../helpers/gitdir.js';
import { makeCheckProject } from './fixture.js';
import type { CheckProject } from './fixture.js';

const engineDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const placeholder: Recipe = { command: ['true'], ready: { kind: 'http' } };
const baseEnv = { PATH: process.env.PATH };

function check(project: CheckProject, home: string, extra: Partial<DiffProjectOptions> = {}) {
  return diffProject({ home, projectRoot: project.repo, recipe: placeholder, checksOnly: true, checkOptions: { baseEnv }, ...extra });
}

const runnerCalls = (project: CheckProject): string[][] =>
  readFileSync(project.runnerLog, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => (JSON.parse(line) as string[]).filter((arg) => !arg.startsWith('--outputFile')));

const entry = (report: Awaited<ReturnType<typeof check>>['report'], id: string) => report.checks?.checks.find((item) => item.id === id);

describe('related tests against a cached full reference run', () => {
  it('runs the reference suite once, then serves it from the cache for later turns with other changed files', async () => {
    const project = makeCheckProject();
    const home = makeTempDir('riron-home-');

    writeRepoFile(project.repo, 'src/a.js', 'module.exports = 11;\n');
    const first = (await check(project, home)).report;
    expect(first.checks?.status).toBe('ran');
    expect(entry(first, 'test')).toMatchObject({ verdict: 'same-pass', scope: 'related', relatedTests: 2, reference: { cached: false, tests: 4 } });
    expect(first.checks?.cache).toMatchObject({ hits: 0, needed: 3 });
    expect(runnerCalls(project)).toEqual([
      ['run', '--reporter=default', '--reporter=json', '--passWithNoTests'], // the whole reference suite, once
      ['related', 'src/a.js', '--run', '--reporter=default', '--reporter=json', '--passWithNoTests'], // only what the change reaches
    ]);

    writeRepoFile(project.repo, 'src/a.js', 'module.exports = 1;\n');
    writeRepoFile(project.repo, 'src/b.js', 'module.exports = 22;\n');
    const second = (await check(project, home)).report;
    expect(entry(second, 'test')).toMatchObject({ verdict: 'same-pass', relatedTests: 1, reference: { cached: true } });
    expect(second.checks?.cache).toMatchObject({ hits: 3, needed: 3, ratePercent: 100 });
    expect(runnerCalls(project).slice(2)).toEqual([['related', 'src/b.js', '--run', '--reporter=default', '--reporter=json', '--passWithNoTests']]); // no second full reference run
  }, 120_000);

  it('a test that passed in the reference and fails now is a check-regression finding; the probe stage is skipped by diff', async () => {
    const project = makeCheckProject();
    const home = makeTempDir('riron-home-');
    writeRepoFile(project.repo, 'tests.json', JSON.stringify({ files: { 'a.test.js': [['a one', 'passed'], ['a two', 'failed']], 'b.test.js': [['b one', 'passed']], 'c.test.js': [['c one', 'passed']] }, related: { 'src/a.js': ['a.test.js'] } }));
    writeRepoFile(project.repo, 'src/a.js', 'module.exports = 11;\n');
    const result = await diffProject({ home, projectRoot: project.repo, recipe: placeholder, checkOptions: { baseEnv } });
    const { report } = result;
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({ kind: 'check-regression', label: 'suspected', evidenceLevel: 'fast check', evidence: { checks: ['test'], items: ['a.test.js::a two'] } });
    expect(report.probesSkipped).toBe('fast-check failure');
    expect(report.runs).toEqual([]);
    expect(report.coverage.probes).toBe(0);
    expect(report.status).toBe('compared');
    expect(entry(report, 'test')?.verdict).toBe('new-failure');
    expect(readFileSync(result.reportPath, 'utf8')).toContain('"probesSkipped": "fast-check failure"');
  }, 120_000);

  it('a flaky new test fails once and passes on re-run in the same copy: flaky, no finding', async () => {
    const project = makeCheckProject();
    const home = makeTempDir('riron-home-');
    writeRepoFile(project.repo, 'tests.json', JSON.stringify({ files: { 'a.test.js': [['a one', 'passed'], ['a two', 'passed']], 'b.test.js': [['b one', 'passed']], 'c.test.js': [['c one', 'passed']], 'new.test.js': [['new flaky', 'flaky']] }, related: {} }));
    writeRepoFile(project.repo, 'new.test.js', '// a new test file\n');
    const { report } = await check(project, home);
    expect(entry(report, 'test')).toMatchObject({ verdict: 'flaky', flake: { failedFirst: ['new.test.js::new flaky'], failedAgain: [] } });
    expect(report.findings).toEqual([]);
    const reruns = runnerCalls(project).filter((call) => call.includes('-t'));
    expect(reruns).toHaveLength(1);
    expect(reruns[0]).toContain('new.test.js');
  }, 120_000);

  it('a reference check that fails is run once more before its result is trusted and cached (a flake is not an existing failure)', async () => {
    const project = makeCheckProject({ tests: { 'a.test.js': [['flaky in the reference', 'flaky']], 'b.test.js': [['b one', 'passed']] }, related: { 'src/a.js': ['a.test.js'] } });
    const home = makeTempDir('riron-home-');
    writeRepoFile(project.repo, 'src/a.js', 'module.exports = 11;\n');
    const { report } = await check(project, home);
    const fullRuns = runnerCalls(project).filter((call) => call[0] === 'run' && !call.includes('-t'));
    expect(fullRuns).toHaveLength(2); // failed once, passed on the re-run in the same copy
    expect(entry(report, 'test')?.reference?.exitCode).toBe(0);
    // both runs are recorded in the cache entry
    const cacheDir = join(home, CHECKS_DIR, projectFolderName(resolve(project.repo)));
    const referenceTree = git(project.repo, ['rev-parse', 'HEAD^{tree}']).stdout.trim();
    const stored = JSON.parse(readFileSync(join(cacheDir, referenceTree, readdirSync(join(cacheDir, referenceTree)).find((name) => name.startsWith('test-')) as string), 'utf8')) as { result: { attempts: { purpose: string; exitCode: number; failedTests?: string[] }[] } };
    expect(stored.result.attempts.map((attempt) => [attempt.purpose, attempt.exitCode])).toEqual([['first', 1], ['retry', 0]]);
    expect(stored.result.attempts[0]?.failedTests).toEqual(['a.test.js::flaky in the reference']);
    expect(entry(report, 'test')?.verdict).toBe('flaky'); // the new version's copy has its own first-run failure, and the guard clears it
    expect(report.findings).toEqual([]);
  }, 120_000);

  it('a deleted source file runs the whole suite on the new version (related selection cannot see its importers)', async () => {
    const project = makeCheckProject({ tests: { 'a.test.js': [['a one', 'passed']], 'b.test.js': [['b one', 'passed']] } });
    const home = makeTempDir('riron-home-');
    git(project.repo, ['rm', '-q', 'src/b.js']);
    const { report } = await check(project, home);
    expect(entry(report, 'test')).toMatchObject({ scope: 'full', verdict: 'same-pass' });
    expect(report.checks?.warnings.join('\n')).toContain('the whole test suite runs on the new version');
  }, 120_000);
});

function editCached(home: string, project: CheckProject, check: string, edit: (entry: { result: Record<string, unknown> }) => void): string {
  const cacheDir = join(home, CHECKS_DIR, projectFolderName(resolve(project.repo)));
  const referenceTree = git(project.repo, ['rev-parse', 'HEAD^{tree}']).stdout.trim();
  const file = join(cacheDir, referenceTree, readdirSync(join(cacheDir, referenceTree)).find((name) => name.startsWith(`${check}-`)) as string);
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as { result: Record<string, unknown> };
  edit(parsed);
  writeFileSync(file, JSON.stringify(parsed));
  return file;
}

describe('re-verification of a cached reference failure that the new version shows fixed', () => {
  it('a test cached as failing that passes on the reference is re-verified, the cache is updated, the verdict recomputed, and a later real regression is caught', async () => {
    const project = makeCheckProject();
    const home = makeTempDir('riron-home-');
    writeRepoFile(project.repo, 'src/a.js', 'module.exports = 11;\n');
    await check(project, home); // fills the cache with a passing reference
    // a false failure gets cached (as a flaky reference run might have left it)
    const file = editCached(home, project, 'test', (entryJson) => {
      const tests = entryJson.result.tests as { key: string; status: string; failure?: string }[];
      const target = tests.find((test) => test.key === 'a.test.js::a one') as { status: string; failure?: string };
      target.status = 'failed';
      target.failure = 'AssertionError: a one failed';
      entryJson.result.exitCode = 1;
    });
    const callsBefore = runnerCalls(project).length;
    const second = (await check(project, home)).report;
    const test = entry(second, 'test');
    expect(test?.verdict).toBe('same-pass'); // recomputed against the updated reference: not "fixed"
    expect(test?.notes.join('\n')).toContain('the cached reference failure of a.test.js::a one was false');
    const reruns = runnerCalls(project).slice(callsBefore).filter((call) => call.includes('-t'));
    expect(reruns).toHaveLength(1); // that one test, on the reference
    expect(reruns[0]).toContain('a.test.js');
    const updated = JSON.parse(readFileSync(file, 'utf8')) as { result: { exitCode: number; tests: { key: string; status: string }[]; attempts: { purpose: string }[] } };
    expect(updated.result.exitCode).toBe(0);
    expect(updated.result.tests.find((item) => item.key === 'a.test.js::a one')?.status).toBe('passed');
    expect(updated.result.attempts.map((attempt) => attempt.purpose)).toContain('reverify');

    // a later real regression in that test is a finding, because the reference is now known to pass it
    writeRepoFile(project.repo, 'tests.json', JSON.stringify({ files: { 'a.test.js': [['a one', 'failed'], ['a two', 'passed']], 'b.test.js': [['b one', 'passed']], 'c.test.js': [['c one', 'passed']] }, related: { 'src/a.js': ['a.test.js'] } }));
    const third = (await check(project, home)).report;
    expect(entry(third, 'test')?.verdict).toBe('new-failure');
    expect(third.findings[0]?.evidence.items).toEqual(['a.test.js::a one']);
  }, 180_000);

  it('a test that still fails on the reference stays "fixed", with a note, and the cache entry is left as it was', async () => {
    const project = makeCheckProject({ tests: { 'a.test.js': [['a one', 'failed'], ['a two', 'passed']], 'b.test.js': [['b one', 'passed']] }, related: { 'src/a.js': ['a.test.js'] } });
    const home = makeTempDir('riron-home-');
    writeRepoFile(project.repo, 'src/a.js', 'module.exports = 11;\n');
    const first = (await check(project, home)).report;
    expect(entry(first, 'test')?.verdict).toBe('same-fail');
    // the new version's tests.json passes it now (a change that fixes the test)
    writeRepoFile(project.repo, 'tests.json', JSON.stringify({ files: { 'a.test.js': [['a one', 'passed'], ['a two', 'passed']], 'b.test.js': [['b one', 'passed']] }, related: { 'src/a.js': ['a.test.js'] } }));
    const second = (await check(project, home)).report;
    expect(entry(second, 'test')).toMatchObject({ verdict: 'fixed' });
    expect(entry(second, 'test')?.notes.join('\n')).toContain('still fails there');
  }, 180_000);

  it('without per-test results the whole check is re-run on the reference', async () => {
    const project = makeCheckProject({ scripts: { build: 'node build.js' } });
    const home = makeTempDir('riron-home-');
    writeRepoFile(project.repo, 'src/a.js', 'module.exports = 11;\n');
    await check(project, home);
    const file = editCached(home, project, 'build', (entryJson) => {
      entryJson.result.exitCode = 1;
    });
    const second = (await check(project, home)).report;
    expect(entry(second, 'build')?.verdict).toBe('same-pass');
    expect(entry(second, 'build')?.notes.join('\n')).toContain('the cached reference failure of build was false');
    expect((JSON.parse(readFileSync(file, 'utf8')) as { result: { exitCode: number } }).result.exitCode).toBe(0);
  }, 180_000);
});

describe('one run copy per version, checks in a fixed order', () => {
  it('a test that reads build output passes because the build ran first in the same copy; the cache records that order', async () => {
    const project = makeCheckProject({ tests: { 'a.test.js': [['reads the build output', 'needs:dist/out.txt']] }, related: { 'src/a.js': ['a.test.js'] } });
    const home = makeTempDir('riron-home-');
    writeRepoFile(project.repo, 'src/a.js', 'module.exports = 11;\n');
    const { report } = await check(project, home);
    expect(entry(report, 'build')?.verdict).toBe('same-pass');
    expect(entry(report, 'test')).toMatchObject({ verdict: 'same-pass' }); // dist/out.txt existed in both versions' copies
    const cacheDir = join(home, CHECKS_DIR, projectFolderName(resolve(project.repo)));
    const referenceTree = report.reference.treeId;
    const stored = Object.fromEntries(
      readdirSync(join(cacheDir, referenceTree)).map((name) => [name.split('-')[0], JSON.parse(readFileSync(join(cacheDir, referenceTree, name), 'utf8')) as { order: string[] }]),
    );
    expect(stored.build?.order).toEqual(['build']);
    expect(stored.typecheck?.order).toEqual(['build', 'typecheck']);
    expect(stored.test?.order).toEqual(['build', 'typecheck', 'test']);
    // the runs happened in this order in one copy per version: every run folder is gone afterwards
    expect(existsSync(join(home, 'runs')) ? readdirSync(join(home, 'runs')) : []).toEqual([]);
  }, 120_000);

  it('the test fails without the build when the build script is removed from the sequence (a different order is a different result)', async () => {
    const project = makeCheckProject({
      scripts: { typecheck: 'node typecheck.js', test: 'vitest run' },
      tests: { 'a.test.js': [['reads the build output', 'needs:dist/out.txt']] },
      related: { 'src/a.js': ['a.test.js'] },
    });
    const home = makeTempDir('riron-home-');
    writeRepoFile(project.repo, 'src/a.js', 'module.exports = 11;\n');
    const { report } = await check(project, home);
    expect(entry(report, 'build')?.verdict).toBe('absent');
    expect(entry(report, 'test')?.verdict).toBe('same-fail'); // nothing built dist, in both versions
  }, 120_000);

  it('only the checks before the last one that has to run are re-run, and they are not counted as cache hits', async () => {
    const project = makeCheckProject();
    const home = makeTempDir('riron-home-');
    writeRepoFile(project.repo, 'src/a.js', 'module.exports = 11;\n');
    await check(project, home);
    // remove only the cached test result of the reference: build and typecheck come before it and have to run again in the copy
    const cacheDir = join(home, CHECKS_DIR, projectFolderName(resolve(project.repo)));
    const referenceTree = git(project.repo, ['rev-parse', 'HEAD^{tree}']).stdout.trim();
    for (const name of readdirSync(join(cacheDir, referenceTree))) {
      if (name.startsWith('test-')) writeFileSync(join(cacheDir, referenceTree, name), '{}');
    }
    const { report } = await check(project, home);
    expect(report.checks?.cache).toMatchObject({ hits: 0, needed: 3 });
    expect(entry(report, 'test')?.reference?.cached).toBe(false);
    expect(entry(report, 'build')?.reference?.cached).toBe(false);
  }, 120_000);
});

describe('results of the new version are reused when that tree becomes the reference', () => {
  it('commit the change, then a later turn finds the build result of the committed tree in the cache', async () => {
    const project = makeCheckProject({ scripts: { build: 'node build.js', typecheck: 'node typecheck.js' } });
    const home = makeTempDir('riron-home-');
    writeRepoFile(project.repo, 'src/a.js', 'module.exports = 11;\n');
    const first = (await check(project, home)).report;
    expect(first.checks?.cache.hits).toBe(0);
    commitAll(project.repo, 'the change');
    writeRepoFile(project.repo, 'src/b.js', 'module.exports = 22;\n');
    const second = (await check(project, home)).report;
    expect(second.reference.treeId).toBe(first.next.treeId);
    expect(entry(second, 'build')?.reference?.cached).toBe(true); // stored as the new version of the first turn
    expect(entry(second, 'typecheck')?.reference?.cached).toBe(true);
    expect(second.checks?.cache).toMatchObject({ hits: 2, needed: 2 });
  }, 120_000);

  it('a related test run is never cached as the new version, so the checks before the tests run again when that tree is the reference', async () => {
    const project = makeCheckProject();
    const home = makeTempDir('riron-home-');
    writeRepoFile(project.repo, 'src/a.js', 'module.exports = 11;\n');
    const first = (await check(project, home)).report;
    commitAll(project.repo, 'the change');
    writeRepoFile(project.repo, 'src/b.js', 'module.exports = 22;\n');
    const second = (await check(project, home)).report;
    expect(second.reference.treeId).toBe(first.next.treeId);
    expect(entry(second, 'test')?.reference?.cached).toBe(false); // only a related subset was run on that tree
    expect(entry(second, 'build')?.reference?.cached).toBe(false); // it comes before the test in the same copy
    expect(second.checks?.cache).toMatchObject({ hits: 0, needed: 3 });
  }, 120_000);

  it('the same tree on both sides runs nothing twice: the reference result stands for the new version', async () => {
    const project = makeCheckProject();
    const home = makeTempDir('riron-home-');
    const { report } = await check(project, home);
    expect(report.checks?.changed).toMatchObject({ added: 0, modified: 0, deleted: 0 });
    expect(entry(report, 'test')).toMatchObject({ verdict: 'same-pass', scope: 'full' });
    expect(runnerCalls(project)).toHaveLength(1);
  }, 120_000);
});

describe('leases', () => {
  it('the lease heartbeat covers the check cache leases of both trees for as long as the checks run', async () => {
    const project = makeCheckProject({ scripts: { build: 'node -e "setTimeout(() => {}, 1500)"' } });
    const home = makeTempDir('riron-home-');
    writeRepoFile(project.repo, 'src/a.js', 'module.exports = 11;\n');
    const beats = new Set<string>();
    await check(project, home, { leaseHeartbeat: { intervalMs: 100, onBeat: (path) => beats.add(path) } });
    const cacheLeases = [...beats].filter((path) => path.includes(`${join(CHECKS_DIR, projectFolderName(resolve(project.repo)))}/checks.leases/`));
    expect(cacheLeases).toHaveLength(2); // the reference tree's and the new tree's
    expect(activeLeaseHeartbeats()).toBe(0);
  }, 120_000);
});

describe('triage, switches and dependencies', () => {
  it('a documentation-only change skips the checks and the probes', async () => {
    const project = makeCheckProject({ files: { 'README.md': '# a\n', 'docs/guide.md': '# g\n' } });
    const home = makeTempDir('riron-home-');
    writeRepoFile(project.repo, 'README.md', '# a\nmore\n');
    writeRepoFile(project.repo, 'docs/new.md', '# new\n');
    const { report } = await diffProject({ home, projectRoot: project.repo, recipe: placeholder, checkOptions: { baseEnv } });
    expect(report.status).toBe('skipped');
    expect(report.reason).toBe('documentation-only change');
    expect(report.probesSkipped).toBe('documentation-only change');
    expect(report.checks).toMatchObject({ status: 'skipped', reason: 'documentation-only change' });
    expect(report.runs).toEqual([]);
    expect(runnerCalls(project)).toEqual([]);
    expect(existsSync(join(home, CHECKS_DIR))).toBe(false); // nothing was run, nothing cached
  }, 120_000);

  it.each([
    ['a deleted markdown file', (repo: string) => git(repo, ['rm', '-q', 'docs/guide.md'])],
    ['an .mdx file', (repo: string) => writeRepoFile(repo, 'page.mdx', '# x\n')],
    ['an .svg file', (repo: string) => writeRepoFile(repo, 'logo.svg', '<svg/>\n')],
    ['a .txt file', (repo: string) => writeRepoFile(repo, 'notes.txt', 'x\n')],
  ])('%s still runs the checks', async (_name, change) => {
    const project = makeCheckProject({ files: { 'README.md': '# a\n', 'docs/guide.md': '# g\n' } });
    const home = makeTempDir('riron-home-');
    writeRepoFile(project.repo, 'README.md', '# a\nmore\n');
    change(project.repo);
    const { report } = await check(project, home);
    expect(report.status).toBe('compared');
    expect(report.checks?.status).toBe('ran');
  }, 120_000);

  it('checks: false (--no-checks) leaves the report without a checks section and runs the probe stage', async () => {
    const project = makeCheckProject({ files: { 'server.js': "require('http').createServer((q, r) => r.end('ok')).listen(Number(process.env.PORT), '127.0.0.1');\n" } });
    const home = makeTempDir('riron-home-');
    writeRepoFile(project.repo, 'src/a.js', 'module.exports = 11;\n');
    const recipe: Recipe = { command: [process.execPath, 'server.js'], ready: { kind: 'http' }, startTimeoutMs: 30_000 };
    const { report } = await diffProject({ home, projectRoot: project.repo, recipe, checks: false });
    expect(report.checks).toBeUndefined();
    expect(report.probesSkipped).toBeUndefined();
    expect(report.runs.map((run) => run.name)).toEqual(['reference-a', 'reference-b', 'new']);
    expect(runnerCalls(project)).toEqual([]);
  }, 120_000);

  it('a dependency change is could-not-verify: dependencies changed, and nothing runs', async () => {
    const project = makeCheckProject();
    const home = makeTempDir('riron-home-');
    writeRepoFile(project.repo, 'package.json', JSON.stringify({ name: 'check-fixture', version: '1.0.0', scripts: { build: 'node build.js', test: 'vitest run' }, devDependencies: { vitest: '1.0.0', left: '1.0.0' } }));
    const { report } = await check(project, home);
    expect(report.checks?.status).toBe('could-not-verify');
    expect(report.checks?.reason).toBe('dependencies changed, and the new version has no package-lock.json or pnpm-lock.yaml, so node_modules cannot be compared with a lockfile');
    expect(report.checks?.dependencies).toMatchObject({ changed: true, verified: false, manager: 'npm' });
    expect(report.checks?.checks.filter((item) => item.verdict === 'could-not-verify').map((item) => item.id)).toEqual(['build', 'typecheck', 'test']);
    expect(runnerCalls(project)).toEqual([]);
  }, 120_000);

  it('a changed test script is reported as a signal, the new version runs its own script, and it is never a finding', async () => {
    const project = makeCheckProject({ tests: { 'a.test.js': [['a one', 'passed']], 'b.test.js': [['b one', 'passed']] }, related: {} });
    const home = makeTempDir('riron-home-');
    writeRepoFile(project.repo, 'package.json', JSON.stringify({ name: 'check-fixture', version: '1.0.0', scripts: { build: 'node build.js', typecheck: 'node typecheck.js', test: 'vitest run --exclude b.test.js' }, devDependencies: { vitest: '1.0.0' } }));
    const { report } = await check(project, home);
    const test = entry(report, 'test');
    expect(test?.script).toBe('vitest run --exclude b.test.js');
    expect(test?.signals.map((signal) => signal.kind)).toEqual(['test-script-changed']);
    expect(test?.signals[0]?.message).toBe('test script changed: "vitest run" → "vitest run --exclude b.test.js"');
    expect(test?.verdict).toBe('same-pass');
    expect(report.findings).toEqual([]);
    expect(runnerCalls(project).some((call) => call.includes('--exclude'))).toBe(true);
  }, 120_000);

  it('the git common dir is identical after a full check and a full diff, timestamps included, and no lease is left', async () => {
    const project = makeCheckProject({ files: { 'server.js': "require('http').createServer((q, r) => r.end('ok')).listen(Number(process.env.PORT), '127.0.0.1');\n" } });
    const home = makeTempDir('riron-home-');
    writeRepoFile(project.repo, 'src/a.js', 'module.exports = 11;\n');
    const dotGit = resolve(project.repo, git(project.repo, ['rev-parse', '--git-common-dir']).stdout.trim());
    const before = listDirFull(dotGit);
    await check(project, home);
    const recipe: Recipe = { command: [process.execPath, 'server.js'], ready: { kind: 'http' }, startTimeoutMs: 30_000 };
    await diffProject({ home, projectRoot: project.repo, recipe, checkOptions: { baseEnv } });
    expect(listDirFull(dotGit)).toEqual(before);
    const cacheDir = join(home, CHECKS_DIR, projectFolderName(resolve(project.repo)));
    expect(readdirSync(join(cacheDir, 'checks.leases'))).toEqual([]);
    expect(existsSync(join(home, 'runs')) ? readdirSync(join(home, 'runs')) : []).toEqual([]);
  }, 180_000);
});

function runCheckCli(args: string[], home: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/check.ts', ...args], {
    cwd: engineDir,
    env: { PATH: process.env.PATH, RIRON_HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  return new Promise((resolvePromise) => child.on('close', (code) => resolvePromise({ code, stdout, stderr })));
}

describe('the check command', () => {
  it('exits 0 with no findings, 1 with a suspected finding and 2 when it cannot verify; prints one line per check', async () => {
    const project = makeCheckProject();
    const home = makeTempDir('riron-home-');
    writeRepoFile(project.repo, 'src/a.js', 'module.exports = 11;\n');
    const clean = await runCheckCli([project.repo], home);
    expect(clean.code).toBe(0);
    expect(clean.stdout).toContain('build: same-pass');
    expect(clean.stdout).toContain('typecheck: same-pass');
    expect(clean.stdout).toContain('lint: absent');
    expect(clean.stdout).toMatch(/test: same-pass \(cached reference, 2 related tests\)|test: same-pass \(2 related tests\)/);
    expect(clean.stdout).toContain('suspected findings: 0');

    writeRepoFile(project.repo, 'typecheck.js', "console.log(\"src/a.js(3,4): error TS2339: Property 'x' does not exist.\"); process.exit(2);\n");
    const broken = await runCheckCli([project.repo], home);
    expect(broken.code).toBe(1);
    expect(broken.stdout).toContain('typecheck: new-failure (cached reference, 1 new error)');
    expect(broken.stdout).toContain("src/a.js: TS2339: Property 'x' does not exist.");
    expect(broken.stdout).toContain('suspected findings: 1');

    const json = await runCheckCli([project.repo, '--json'], home);
    expect(json.code).toBe(1);
    expect((JSON.parse(json.stdout) as { findings: { kind: string }[] }).findings[0]?.kind).toBe('check-regression');

    writeRepoFile(project.repo, 'package.json', JSON.stringify({ name: 'check-fixture', version: '1.0.0', scripts: { test: 'vitest run' }, devDependencies: { vitest: '1.0.0', other: '1.0.0' } }));
    const changed = await runCheckCli([project.repo], home);
    expect(changed.code).toBe(2);
    expect(changed.stdout).toContain('checks: could not verify: dependencies changed');
    expect((await runCheckCli([], home)).code).toBe(2);
  }, 180_000);
});

describe('hangs: the adaptive time limit of the new version', () => {
  // `check.js` is the test script. `hang.flag` makes it hang; `bad.flag` makes the first run in a copy fail and every later run in that copy hang (a failing run, then a re-run that hangs).
  const CHECK_JS = `const fs = require('fs');
if (fs.existsSync('bad.flag')) { if (!fs.existsSync('.ran')) { fs.writeFileSync('.ran', '1'); process.exit(1); } setInterval(() => {}, 1000); }
else if (fs.existsSync('hang.flag')) setInterval(() => {}, 1000);
else console.log('ok');
`;
  const hangProject = () => makeCheckProject({ scripts: { test: 'node check.js' }, files: { 'check.js': CHECK_JS } });
  const policy = { floorMs: 1500 };
  const configured = (testMs: number): Recipe => ({ ...placeholder, checks: { test: testMs } });
  const nextOf = (report: Awaited<ReturnType<typeof check>>['report']) => entry(report, 'test')?.next;

  it('with a cached reference of 0.5 s the new version is killed at max(floor, 5 x 0.5 s) and reported as a hang that names the limit', async () => {
    const project = hangProject();
    const home = makeTempDir('riron-home-');
    writeRepoFile(project.repo, 'src/a.js', 'module.exports = 11;\n');
    const first = (await check(project, home, { recipe: configured(60_000), checkOptions: { baseEnv, timeoutPolicy: policy } })).report;
    expect(entry(first, 'test')).toMatchObject({ verdict: 'same-pass', timeoutMs: 1500 }); // the reference ran fresh, then the new version ran under max(floor, 5 x what it took)
    editCached(home, project, 'test', (cached) => {
      cached.result.durationMs = 500;
    });

    writeRepoFile(project.repo, 'hang.flag', 'x');
    const started = performance.now();
    const second = (await check(project, home, { recipe: configured(60_000), checkOptions: { baseEnv, timeoutPolicy: policy } })).report;
    const took = performance.now() - started;
    const test = entry(second, 'test');
    expect(test).toMatchObject({ verdict: 'new-failure', detail: 'hang: killed at 2.5 s; reference 0.5 s', timeoutMs: 2500, reference: { cached: true, durationMs: 500 }, next: { endReason: 'riron-timeout', timeoutMs: 2500 } });
    expect(took).toBeLessThan(30_000); // nowhere near the configured 60 s
    expect(second.findings).toHaveLength(1);
    expect(second.findings[0]?.summary).toBe('test now fails: hang: killed at 2.5 s; reference 0.5 s');
    expect(formatChecks(second.checks as NonNullable<typeof second.checks>)).toContain('test: new-failure (hang: killed at 2.5 s; reference 0.5 s)');
    expect(formatChecks(second.checks as NonNullable<typeof second.checks>).join('\n')).toContain('limit 2.5 s');
  }, 120_000);

  it('the limit never goes above the configured one', async () => {
    const project = hangProject();
    const home = makeTempDir('riron-home-');
    writeRepoFile(project.repo, 'src/a.js', 'module.exports = 11;\n');
    await check(project, home, { recipe: configured(2000), checkOptions: { baseEnv, timeoutPolicy: policy } });
    editCached(home, project, 'test', (cached) => {
      cached.result.durationMs = 1100; // 5 x 1.1 s would be 5.5 s
    });
    writeRepoFile(project.repo, 'hang.flag', 'x');
    const { report } = await check(project, home, { recipe: configured(2000), checkOptions: { baseEnv, timeoutPolicy: policy } });
    expect(nextOf(report)).toMatchObject({ endReason: 'riron-timeout', timeoutMs: 2000 });
    expect(entry(report, 'test')?.verdict).toBe('could-not-verify'); // the reference needed over half of the limit
  }, 120_000);

  it('without a reference result that ended normally, the configured limit applies', async () => {
    // the reference hangs too (the flag is committed), so there is no duration to go by
    const project = makeCheckProject({ scripts: { test: 'node check.js' }, files: { 'check.js': CHECK_JS, 'hang.flag': 'x' } });
    const home = makeTempDir('riron-home-');
    writeRepoFile(project.repo, 'src/a.js', 'module.exports = 11;\n');
    const { report } = await check(project, home, { recipe: configured(2500), checkOptions: { baseEnv, timeoutPolicy: { floorMs: 1000 } } });
    expect(entry(report, 'test')?.reference).toMatchObject({ endReason: 'riron-timeout', timeoutMs: 2500 });
    expect(nextOf(report)).toMatchObject({ endReason: 'riron-timeout', timeoutMs: 2500 }); // not the 1 s floor
    expect(entry(report, 'test')?.verdict).toBe('could-not-verify');
  }, 120_000);

  it('the flake re-run of a check that fails and then hangs is bounded by the same limit as the first run, and both durations are reported', async () => {
    const project = hangProject();
    const home = makeTempDir('riron-home-');
    writeRepoFile(project.repo, 'src/a.js', 'module.exports = 11;\n');
    await check(project, home, { recipe: configured(60_000), checkOptions: { baseEnv, timeoutPolicy: policy } });
    editCached(home, project, 'test', (cached) => {
      cached.result.durationMs = 200; // limit: max(1.5 s, 1 s)
    });
    writeRepoFile(project.repo, 'bad.flag', 'x');
    const started = performance.now();
    const { report } = await check(project, home, { recipe: configured(60_000), checkOptions: { baseEnv, timeoutPolicy: policy } });
    expect(performance.now() - started).toBeLessThan(30_000);
    const test = entry(report, 'test');
    expect(test?.verdict).toBe('new-failure'); // the re-run said nothing, so the failure stands
    expect(test?.timeoutMs).toBe(1500);
    expect(test?.flake).toMatchObject({ rerunEndReason: 'riron-timeout', rerunTimeoutMs: 1500, failedAgain: ['test script'] });
    expect(test?.flake?.firstRunMs).toBeLessThan(1500); // the first run failed at once
    expect(test?.flake?.rerunMs).toBeGreaterThanOrEqual(1500); // the re-run was killed at the same limit
    expect(test?.flake?.rerunMs).toBeLessThan(5000);
    expect(test?.notes.join('\n')).toContain('the flake-guard re-run did not finish (it hung: killed at 1.5 s)');
    const text = formatChecks(report.checks as NonNullable<typeof report.checks>).join('\n');
    expect(text).toContain('did not finish (riron-timeout)');
    expect(text).toMatch(/first run \d+\.\d s, re-run \d+\.\d s, limit 1\.5 s each/);
  }, 120_000);

  it('a reference that failed and was retried reports how much time came from each attempt', async () => {
    const project = makeCheckProject({ scripts: { test: 'node check.js' }, files: { 'check.js': "process.exit(1);\n" } });
    const home = makeTempDir('riron-home-');
    writeRepoFile(project.repo, 'src/a.js', 'module.exports = 11;\n');
    const { report } = await check(project, home, { recipe: configured(60_000), checkOptions: { baseEnv, timeoutPolicy: policy } });
    const reference = entry(report, 'test')?.reference;
    expect(reference?.attempts?.map((attempt) => attempt.purpose)).toEqual(['first', 'retry']);
    expect(formatChecks(report.checks as NonNullable<typeof report.checks>).join('\n')).toMatch(/reference \d+\.\d s \(first \d+\.\d s \+ retry \d+\.\d s\)/);
  }, 120_000);
});

describe('the machine sleeps during a check (Revision 3, B; simulated: the fake runner bumps a clock file, no real sleeping)', () => {
  /** A project whose fake runner can "sleep": it appends 120 s to a file that the test's clock adds to performance.now(). */
  function sleepyProject(tests: Record<string, [string, string][]> = { 'a.test.js': [['a one', 'passed'], ['a two', 'passed']], 'b.test.js': [['b one', 'passed']] }) {
    const clockFile = join(makeTempDir('riron-clock-'), 'offset.txt');
    writeFileSync(clockFile, '');
    const project = makeCheckProject({ tests, related: { 'src/a.js': ['a.test.js'] }, clockFile });
    const offset = (): number => readFileSync(clockFile, 'utf8').split('\n').reduce((sum, line) => sum + (line === '' ? 0 : Number(line)), 0);
    const clock = { now: () => performance.now() + offset() };
    return { project, clock, checkWith: (home: string) => check(project, home, { checkOptions: { baseEnv, clock } }) };
  }
  /** Writes the new version's tests.json: a one gets this status; the rest passes. */
  const newVersion = (project: CheckProject, status: string, clockFile = JSON.parse(readFileSync(join(project.repo, 'tests.json'), 'utf8')).clockFile as string): void => {
    writeRepoFile(project.repo, 'tests.json', JSON.stringify({ files: { 'a.test.js': [['a one', status], ['a two', 'passed']], 'b.test.js': [['b one', 'passed']] }, related: { 'src/a.js': ['a.test.js'] }, clockFile }));
    writeRepoFile(project.repo, 'src/a.js', 'module.exports = 11;\n');
  };
  const relatedRuns = (project: CheckProject): number => runnerCalls(project).filter((call) => call[0] === 'related').length;
  const cachedFiles = (home: string, project: CheckProject): string[] => {
    const cacheDir = join(home, CHECKS_DIR, projectFolderName(resolve(project.repo)));
    const referenceTree = git(project.repo, ['rev-parse', 'HEAD^{tree}']).stdout.trim();
    return existsSync(join(cacheDir, referenceTree)) ? readdirSync(join(cacheDir, referenceTree)) : [];
  };

  it('a new-version failure that slept and then passes on the re-run is reported as passed', async () => {
    const { project, checkWith } = sleepyProject();
    const home = makeTempDir('riron-home-');
    newVersion(project, 'sleep-fail-once');
    const { report } = await checkWith(home);
    const test = entry(report, 'test');
    expect(test).toMatchObject({ verdict: 'same-pass', sleepRerun: { slept: 'the first run', replaced: true } });
    expect(test?.sleepRerun?.firstSuspendedMs).toBeGreaterThan(100_000);
    expect(test?.detail).toMatch(/re-run: the machine slept 1\d\d s during the first run/);
    expect(test?.next?.attempts?.map((attempt) => attempt.purpose)).toEqual(['first', 'sleep-rerun']);
    expect(test?.next?.attempts?.[0]?.suspendedMs).toBeGreaterThan(100_000);
    expect(test?.next?.attempts?.[1]?.suspendedMs).toBeUndefined();
    expect(report.findings).toEqual([]);
    expect(relatedRuns(project)).toBe(2); // the first run and the sleep re-run
    expect(formatChecks(report.checks as NonNullable<typeof report.checks>).join('\n')).toMatch(/test: same-pass \(.*re-run: the machine slept 1\d\d s during the first run\)/);
  }, 180_000);

  it('a failure that slept and fails again without sleep is a new-failure and a finding', async () => {
    const { project, checkWith } = sleepyProject();
    const home = makeTempDir('riron-home-');
    newVersion(project, 'sleep-fail-then-fail');
    const { report } = await checkWith(home);
    const test = entry(report, 'test');
    expect(test).toMatchObject({ verdict: 'new-failure', sleepRerun: { replaced: true } });
    expect(test?.sleepRerun?.rerunSuspendedMs).toBeUndefined();
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]?.evidence.items).toEqual(['a.test.js::a one']);
    expect(relatedRuns(project)).toBe(2);
  }, 180_000);

  it('two sleeping runs give could-not-verify, not a finding', async () => {
    const { project, checkWith } = sleepyProject();
    const home = makeTempDir('riron-home-');
    newVersion(project, 'sleep-fail');
    const { report } = await checkWith(home);
    const test = entry(report, 'test');
    expect(test).toMatchObject({ verdict: 'could-not-verify', reason: 'the machine slept during both runs', sleepRerun: { replaced: false } });
    expect(test?.sleepRerun?.rerunSuspendedMs).toBeGreaterThan(100_000);
    expect(test?.newItems).toEqual([]);
    expect(report.findings).toEqual([]);
    expect(relatedRuns(project)).toBe(2); // at most one sleep re-run
  }, 180_000);

  it('a passing check that slept is not re-run', async () => {
    const { project, checkWith } = sleepyProject();
    const home = makeTempDir('riron-home-');
    newVersion(project, 'sleep-pass');
    const { report } = await checkWith(home);
    const test = entry(report, 'test');
    expect(test?.verdict).toBe('same-pass');
    expect(test?.sleepRerun).toBeUndefined();
    expect(test?.next?.suspendedMs).toBeGreaterThan(100_000); // the attempt keeps its suspendedMs
    expect(relatedRuns(project)).toBe(1);
  }, 180_000);

  it('a reference failure that slept is never cached or used as evidence: the retry decides (it passes)', async () => {
    const { project, checkWith } = sleepyProject({ 'a.test.js': [['a one', 'sleep-fail-once'], ['a two', 'passed']], 'b.test.js': [['b one', 'passed']] });
    const home = makeTempDir('riron-home-');
    writeRepoFile(project.repo, 'src/a.js', 'module.exports = 11;\n');
    const { report } = await checkWith(home);
    const test = entry(report, 'test');
    expect(test?.reference?.attempts?.map((attempt) => [attempt.purpose, attempt.exitCode])).toEqual([['first', 1], ['retry', 0]]);
    expect(test?.reference?.attempts?.[0]?.suspendedMs).toBeGreaterThan(100_000);
    expect(test?.reference?.exitCode).toBe(0);
    expect(test?.verdict).toBe('same-pass');
    const stored = editCached(home, project, 'test', () => undefined);
    const cached = JSON.parse(readFileSync(stored, 'utf8')) as { result: { exitCode: number; suspendedMs?: number; attempts: { purpose: string; suspendedMs?: number }[]; notes: string[] } };
    expect(cached.result.exitCode).toBe(0);
    expect(cached.result.attempts[0]?.suspendedMs).toBeGreaterThan(100_000);
    expect(cached.result.notes.join('\n')).toMatch(/passed on re-run/);
    expect(cached.result.notes.join('\n')).toMatch(/slept 1\d\d s during the first reference run/);
  }, 180_000);

  it('a reference failure that slept and fails again without sleep: the second run is the evidence that is cached', async () => {
    const { project, checkWith } = sleepyProject({ 'a.test.js': [['a one', 'sleep-fail-then-fail'], ['a two', 'passed']], 'b.test.js': [['b one', 'passed']] });
    const home = makeTempDir('riron-home-');
    writeRepoFile(project.repo, 'src/a.js', 'module.exports = 11;\n');
    await checkWith(home);
    const cached = JSON.parse(readFileSync(editCached(home, project, 'test', () => undefined), 'utf8')) as { result: { exitCode: number; suspendedMs?: number; attempts: { purpose: string; exitCode: number; suspendedMs?: number }[] } };
    expect(cached.result.exitCode).toBe(1);
    expect(cached.result.suspendedMs).toBeUndefined(); // the cached result is the retry, which did not sleep
    expect(cached.result.attempts.map((attempt) => attempt.purpose)).toEqual(['first', 'retry']);
    expect(cached.result.attempts[0]?.suspendedMs).toBeGreaterThan(100_000);
  }, 180_000);

  it('two slept failing reference attempts give could-not-verify and nothing is cached', async () => {
    const { project, checkWith } = sleepyProject({ 'a.test.js': [['a one', 'sleep-fail'], ['a two', 'passed']], 'b.test.js': [['b one', 'passed']] });
    const home = makeTempDir('riron-home-');
    writeRepoFile(project.repo, 'src/a.js', 'module.exports = 11;\n');
    const { report } = await checkWith(home);
    const test = entry(report, 'test');
    expect(test).toMatchObject({ verdict: 'could-not-verify', reason: 'the machine slept during both reference runs' });
    expect(report.findings).toEqual([]);
    expect(cachedFiles(home, project).filter((name) => name.startsWith('test-'))).toEqual([]); // build and typecheck are cached, the test result is not
    expect(cachedFiles(home, project).some((name) => name.startsWith('build-'))).toBe(true);
  }, 180_000);

  it('a re-verification that slept and failed leaves the cache unchanged and the test could-not-verify', async () => {
    const flag = join(makeTempDir('riron-flag-'), 'slow.flag');
    const { project, checkWith } = sleepyProject({ 'a.test.js': [['a one', `if:${flag}:sleep-fail`], ['a two', 'passed']], 'b.test.js': [['b one', 'passed']] });
    const home = makeTempDir('riron-home-');
    newVersion(project, 'passed');
    await checkWith(home); // the flag does not exist yet: the reference passes and its result is cached
    const file = editCached(home, project, 'test', (cached) => {
      const tests = cached.result.tests as { key: string; status: string; failure?: string }[];
      const target = tests.find((item) => item.key === 'a.test.js::a one') as { status: string; failure?: string };
      target.status = 'failed';
      target.failure = 'AssertionError: a one failed';
      cached.result.exitCode = 1;
    });
    const before = readFileSync(file, 'utf8');
    writeFileSync(flag, 'x'); // from now on a one fails on the reference, and the machine "sleeps" while it does
    const { report } = await checkWith(home);
    const test = entry(report, 'test');
    expect(test).toMatchObject({ verdict: 'could-not-verify' });
    expect(test?.reason).toMatch(/slept during the re-verification of the cached reference failure of a\.test\.js::a one/);
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(report.findings).toEqual([]);
  }, 180_000);
});

/** What an agent leaves after `npm install`: the lockfile, the package folders and the hidden lockfile (dated the way npm does: folders first). */
function installNpm(repo: string, devDependencies: Record<string, string>): void {
  const pkg = { name: 'check-fixture', version: '1.0.0', scripts: { build: 'node build.js', typecheck: 'node typecheck.js', test: 'vitest run' }, devDependencies };
  writeRepoFile(repo, 'package.json', JSON.stringify(pkg));
  const packages = Object.fromEntries(Object.entries(devDependencies).map(([name, version]) => [`node_modules/${name}`, { version, dev: true, resolved: `https://registry.example/${name}-${version}.tgz`, integrity: `sha512-${name}` }]));
  const lock = { name: 'check-fixture', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'check-fixture', version: '1.0.0', devDependencies }, ...packages } };
  writeRepoFile(repo, 'package-lock.json', JSON.stringify(lock));
  const now = Date.now() / 1000;
  for (const [name, version] of Object.entries(devDependencies)) {
    mkdirSync(join(repo, 'node_modules', name), { recursive: true });
    writeFileSync(join(repo, 'node_modules', name, 'package.json'), JSON.stringify({ name, version }));
    utimesSync(join(repo, 'node_modules', name), now - 100, now - 100);
  }
  writeFileSync(join(repo, 'node_modules', '.package-lock.json'), JSON.stringify({ ...lock, packages }));
  utimesSync(join(repo, 'node_modules', '.package-lock.json'), now - 50, now - 50);
}

/** Runs the checks once on an ordinary change, so the reference tree's results are cached; then puts the change back. */
async function warmCache(project: CheckProject, home: string): Promise<void> {
  writeRepoFile(project.repo, 'src/a.js', 'module.exports = 11;\n');
  await check(project, home);
  writeRepoFile(project.repo, 'src/a.js', 'module.exports = 1;\n');
}

const NEW_DEPS = { vitest: '1.0.0', left: '1.0.0' };

describe('dependency-change turns: the new version is checked against cached reference results (Task 7d)', () => {
  it('npm, matching: the new version runs, a new test failure is a check-regression, and the reference is served from the cache', async () => {
    const project = makeCheckProject();
    const home = makeTempDir('riron-home-');
    await warmCache(project, home);
    const before = runnerCalls(project).length;
    installNpm(project.repo, NEW_DEPS);
    writeRepoFile(project.repo, 'tests.json', JSON.stringify({ files: { 'a.test.js': [['a one', 'passed'], ['a two', 'failed']], 'b.test.js': [['b one', 'passed']], 'c.test.js': [['c one', 'passed']] }, related: { 'src/a.js': ['a.test.js'], 'src/b.js': ['b.test.js'] } }));
    const { report } = await check(project, home);
    expect(report.checks?.status).toBe('ran');
    expect(report.checks?.dependencies).toMatchObject({ changed: true, verified: true, manager: 'npm' });
    expect(report.checks?.dependencies?.reason).toBeUndefined();
    expect(entry(report, 'test')).toMatchObject({ verdict: 'new-failure', reference: { cached: true }, scope: 'full' });
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({ kind: 'check-regression', evidence: { checks: ['test'], items: ['a.test.js::a two'] } });
    // the new version's full run and its flake-guard re-run; the reference suite was not run again
    expect(runnerCalls(project).slice(before).map((call) => call.includes('-t'))).toEqual([false, true]);
    expect(report.checks?.timing.referenceMs).toBe(0);
    expect(formatChecks(report.checks as NonNullable<typeof report.checks>)[0]).toContain('dependencies: changed; node_modules matches the new lockfile (npm,');
  }, 120_000);

  it('the probe stage stays could-not-verify on a dependency-change turn, with the reason that the reference app cannot start', async () => {
    const project = makeCheckProject();
    const home = makeTempDir('riron-home-');
    await warmCache(project, home);
    installNpm(project.repo, NEW_DEPS);
    const { report } = await diffProject({ home, projectRoot: project.repo, recipe: placeholder, checkOptions: { baseEnv } });
    expect(report.checks?.status).toBe('ran');
    expect(report.checks?.dependencies?.verified).toBe(true);
    expect(entry(report, 'test')?.verdict).toBe('same-pass');
    expect(report.status).toBe('could-not-verify');
    expect(report.reason).toBe('dependencies changed; probes need the reference app, which cannot start without its own dependencies (Riron runs no installs)');
    expect(report.runs).toEqual([]);
    expect(report.findings).toEqual([]);
  }, 120_000);

  it('no cached reference result: every check is could-not-verify with the "not cached" reason, and nothing is run on either side', async () => {
    const project = makeCheckProject();
    const home = makeTempDir('riron-home-');
    installNpm(project.repo, NEW_DEPS);
    const { report } = await check(project, home);
    expect(report.checks?.status).toBe('could-not-verify');
    expect(report.checks?.reason).toBe(REFERENCE_NOT_CACHED_REASON);
    expect(REFERENCE_NOT_CACHED_REASON).toBe("dependencies changed and the reference's result for this check is not cached; Riron cannot run the reference with the new dependencies");
    expect(report.checks?.checks.filter((item) => item.verdict !== 'absent').map((item) => [item.id, item.verdict, item.reason])).toEqual([
      ['build', 'could-not-verify', REFERENCE_NOT_CACHED_REASON],
      ['typecheck', 'could-not-verify', REFERENCE_NOT_CACHED_REASON],
      ['test', 'could-not-verify', REFERENCE_NOT_CACHED_REASON],
    ]);
    expect(report.checks?.warnings).toContain(REFERENCE_NEVER_CHECKED_NOTE);
    expect(report.checks?.dependencies).toMatchObject({ verified: true });
    expect(runnerCalls(project)).toEqual([]); // a fake runner that records every call: none
    expect(report.findings).toEqual([]);
  }, 120_000);

  it('partly cached: typecheck (cached) runs on the new version and is compared; test (not cached) is could-not-verify and is not run', async () => {
    const project = makeCheckProject();
    const home = makeTempDir('riron-home-');
    await warmCache(project, home);
    const cacheDir = join(home, CHECKS_DIR, projectFolderName(resolve(project.repo)));
    const referenceTree = git(project.repo, ['rev-parse', 'HEAD^{tree}']).stdout.trim();
    for (const name of readdirSync(join(cacheDir, referenceTree)).filter((file) => file.startsWith('test-'))) rmSync(join(cacheDir, referenceTree, name));
    const before = runnerCalls(project).length;
    installNpm(project.repo, NEW_DEPS);
    writeRepoFile(project.repo, 'diagnostics.txt', "src/a.js(3,4): error TS2339: Property 'x' does not exist.\n");
    const { report } = await check(project, home);
    expect(report.checks?.status).toBe('ran');
    expect(entry(report, 'build')).toMatchObject({ verdict: 'same-pass', reference: { cached: true } });
    expect(entry(report, 'typecheck')).toMatchObject({ verdict: 'new-failure', reference: { cached: true } });
    expect(entry(report, 'test')).toMatchObject({ verdict: 'could-not-verify', reason: REFERENCE_NOT_CACHED_REASON });
    expect(report.findings.map((finding) => finding.evidence.checks)).toEqual([['typecheck']]);
    expect(runnerCalls(project).length).toBe(before); // the test runner was never called: not on the reference, and not on the new version
    expect(report.checks?.warnings).toContain(REFERENCE_NEVER_CHECKED_NOTE);
  }, 120_000);

  it('a rule that would run the reference: a cached reference failure the new version fixes is could-not-verify, and the reference is not re-run', async () => {
    const project = makeCheckProject({ tests: { 'a.test.js': [['a one', 'passed'], ['a two', 'failed']], 'b.test.js': [['b one', 'passed']] }, related: { 'src/a.js': ['a.test.js'] } });
    const home = makeTempDir('riron-home-');
    await warmCache(project, home); // the reference fails 'a two' (twice: the retry), and that is cached
    const before = runnerCalls(project).length;
    installNpm(project.repo, NEW_DEPS);
    writeRepoFile(project.repo, 'tests.json', JSON.stringify({ files: { 'a.test.js': [['a one', 'passed'], ['a two', 'passed']], 'b.test.js': [['b one', 'passed']] }, related: { 'src/a.js': ['a.test.js'] } }));
    const { report } = await check(project, home);
    expect(entry(report, 'test')).toMatchObject({ verdict: 'could-not-verify', reason: REVERIFY_NEEDS_REFERENCE_REASON, reference: { cached: true } });
    expect(entry(report, 'test')?.notes.join('\n')).toContain('cannot run on a dependency-change turn');
    expect(report.findings).toEqual([]);
    expect(runnerCalls(project).slice(before)).toHaveLength(1); // only the new version's full run; no re-verification (-t) on the reference
    expect(runnerCalls(project).slice(before)[0]).not.toContain('-t');
  }, 120_000);

  it('an install that did not finish is could-not-verify, with the reason, and nothing is run', async () => {
    const project = makeCheckProject();
    const home = makeTempDir('riron-home-');
    await warmCache(project, home);
    const before = runnerCalls(project).length;
    installNpm(project.repo, NEW_DEPS);
    rmSync(join(project.repo, 'node_modules', '.package-lock.json'));
    const { report } = await check(project, home);
    expect(report.checks?.status).toBe('could-not-verify');
    expect(report.checks?.dependencies).toMatchObject({ changed: true, verified: false, manager: 'npm', reason: 'no node_modules/.package-lock.json: the install may not have finished' });
    expect(report.checks?.reason).toBe('dependencies changed, and no node_modules/.package-lock.json: the install may not have finished');
    expect(runnerCalls(project).length).toBe(before);
    expect(formatChecks(report.checks as NonNullable<typeof report.checks>)).toContain('dependencies: changed; node_modules not verified (npm): no node_modules/.package-lock.json: the install may not have finished');
  }, 120_000);

  it('a yarn lockfile is could-not-verify with the npm-and-pnpm-only reason', async () => {
    const project = makeCheckProject();
    const home = makeTempDir('riron-home-');
    await warmCache(project, home);
    writeRepoFile(project.repo, 'yarn.lock', '# yarn lockfile v1\n');
    writeRepoFile(project.repo, 'package.json', JSON.stringify({ name: 'check-fixture', version: '1.0.0', scripts: { build: 'node build.js', typecheck: 'node typecheck.js', test: 'vitest run' }, devDependencies: NEW_DEPS }));
    const { report } = await check(project, home);
    expect(report.checks?.status).toBe('could-not-verify');
    expect(report.checks?.dependencies).toMatchObject({ verified: false, manager: 'yarn', reason: 'dependency changes are verified for npm and pnpm only' });
  }, 120_000);
});
