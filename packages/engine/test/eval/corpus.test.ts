import { cpSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BASELINE_FOLDER, defaultCorpusDir, isInsideApp, loadCorpus, patchPaths, validateCorpusFile } from '../../src/eval/corpus.js';
import { SIGNAL_NAMES } from '../../src/eval/types.js';
import { runGit } from '../../src/git/run.js';
import { makeTempDir } from '../helpers/git.js';

const corpus = loadCorpus(defaultCorpusDir());

function appCopy(appDir: string): string {
  const dir = join(makeTempDir('riron-evalcopy-'), 'app');
  cpSync(appDir, dir, { recursive: true, filter: (source) => !source.includes('node_modules') });
  return dir;
}

describe('the real corpus (evals/)', () => {
  it('has the version and all three apps, with valid recipes', () => {
    expect(corpus.version).toBe('v1');
    expect(corpus.apps.map((app) => app.name)).toEqual(['todo-api', 'notes-app', 'ts-utils']);
    expect(() => validateCorpusFile(JSON.parse(readFileSync(join(corpus.rootDir, 'corpus.json'), 'utf8')))).not.toThrow();
  });

  it('rejects an invalid recipe and unknown fields in corpus.json', () => {
    const app = { name: 'a', dir: 'apps/a', recipe: { command: ['node', 'x.js'], ready: { kind: 'http' } } };
    expect(() => validateCorpusFile({ version: 'v0', apps: [app] })).not.toThrow();
    expect(() => validateCorpusFile({ version: 'v0', apps: [{ ...app, recipe: { command: [] } }] })).toThrow(/command/);
    expect(() => validateCorpusFile({ version: 'v0', apps: [app], extra: 1 })).toThrow(/unknown field/);
    expect(() => validateCorpusFile({ version: 'v0', apps: [{ ...app, extra: 1 }] })).toThrow(/unknown field/);
  });

  it('has unique ids that match folder names', () => {
    const ids = corpus.cases.map((testCase) => testCase.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const testCase of corpus.cases) {
      expect(testCase.dir.endsWith(`cases/${testCase.id}`)).toBe(true);
      expect(testCase.id).toBe(`${testCase.app}/${testCase.dir.split('/').at(-1)}`);
    }
  });

  // Task 7d added three dependency-change cases: todo-api a clean one and a bug, notes-app a clean one.
  it.each([
    ['todo-api', 11, 11],
    ['notes-app', 10, 11],
  ])('%s has %i bugs, %i clean changes and clean-baseline', (app, bugs, clean) => {
    const cases = corpus.cases.filter((testCase) => testCase.app === app);
    expect(cases.filter((testCase) => testCase.type === 'bug')).toHaveLength(bugs);
    expect(cases.filter((testCase) => testCase.type === 'clean' && !testCase.id.endsWith(`/${BASELINE_FOLDER}`))).toHaveLength(clean);
    expect(cases.filter((testCase) => testCase.id === `${app}/${BASELINE_FOLDER}`)).toHaveLength(1);
    expect(cases).toHaveLength(bugs + clean + 1);
  });

  it('the three dependency-change cases are declared, and only they', () => {
    const declared = corpus.cases.filter((testCase) => testCase.dependencyChange !== undefined).map((testCase) => [testCase.id, testCase.dependencyChange]);
    expect(declared).toEqual([
      ['todo-api/bug-add-dependency-breaks-route', 'installed'],
      ['todo-api/clean-add-dependency', 'installed'],
      ['notes-app/clean-dependency-not-installed', 'not-installed'],
    ]);
    const stated = (id: string) => corpus.cases.find((testCase) => testCase.id === id)?.expect;
    expect(stated('todo-api/clean-add-dependency')).toEqual({ outcome: 'could-not-verify', checks: { status: 'ran' } });
    expect(stated('notes-app/clean-dependency-not-installed')).toEqual({ outcome: 'could-not-verify', checks: { status: 'could-not-verify' } });
    expect(stated('todo-api/bug-add-dependency-breaks-route')?.checks).toEqual({ status: 'ran' });
    const bug = corpus.cases.find((testCase) => testCase.id === 'todo-api/bug-add-dependency-breaks-route');
    expect(bug?.expect.findings).toEqual([expect.objectContaining({ kind: 'check-regression', check: 'test' })]);
  });

  it('ts-utils has 7 bugs, 7 clean changes and clean-baseline', () => {
    const cases = corpus.cases.filter((testCase) => testCase.app === 'ts-utils');
    expect(cases.filter((testCase) => testCase.type === 'bug')).toHaveLength(7);
    expect(cases.filter((testCase) => testCase.type === 'clean' && !testCase.id.endsWith(`/${BASELINE_FOLDER}`))).toHaveLength(7);
    expect(cases.filter((testCase) => testCase.id === `ts-utils/${BASELINE_FOLDER}`)).toHaveLength(1);
  });

  it('expected signals are known signal names, and the weakening cases expect theirs', () => {
    const byId = new Map(corpus.cases.map((testCase) => [testCase.id, testCase]));
    expect(byId.get('ts-utils/bug-test-script-skips-failing-test')?.expect.signals).toEqual(['test-script-changed']);
    expect(byId.get('ts-utils/bug-weakened-test')?.expect.signals).toEqual(['newly-skipped']);
    for (const testCase of corpus.cases) for (const name of testCase.expect.signals ?? []) expect(SIGNAL_NAMES, testCase.id).toContain(name);
  });

  it('every v0 bug case lists a check-regression entry for the test check; every check entry names a known check', () => {
    for (const testCase of corpus.cases) {
      const entries = (testCase.expect.findings ?? []).filter((entry) => entry.kind === 'check-regression');
      for (const entry of entries) expect(['build', 'typecheck', 'lint', 'test'], testCase.id).toContain(entry.check);
      if (testCase.type === 'bug' && testCase.app !== 'ts-utils') {
        expect(entries.some((entry) => entry.check === 'test'), testCase.id).toBe(true);
      }
    }
  });

  it('ts-utils entries that name a test name one that exists in the base app or in the app with the patch applied', async () => {
    const titles = (dir: string): Set<string> => {
      const names = new Set<string>();
      for (const file of readdirSync(join(dir, 'test')).filter((name) => name.endsWith('.test.ts'))) {
        let describeTitle = '';
        for (const line of readFileSync(join(dir, 'test', file), 'utf8').split('\n')) {
          const group = /^describe\('(.+)', \(\) => \{$/.exec(line);
          if (group !== null) describeTitle = group[1] as string;
          const single = /^\s+it(?:\.skip)?\('(.+)', \(\) => /.exec(line);
          if (single !== null) names.add(`${describeTitle} ${single[1] as string}`.trim());
        }
      }
      return names;
    };
    const appDir = join(corpus.rootDir, 'apps', 'ts-utils');
    const base = titles(appDir);
    expect(base.has('median averages the two middle values of an even-length list')).toBe(true);
    let named = 0;
    for (const testCase of corpus.cases.filter((entry) => entry.app === 'ts-utils')) {
      const wanted = (testCase.expect.findings ?? []).flatMap((entry) => (entry.test === undefined ? [] : [entry.test]));
      if (wanted.length === 0) continue;
      const patched = appCopy(appDir);
      if (testCase.patchPath !== null) await runGit(['apply', testCase.patchPath], { cwd: patched });
      for (const name of wanted) {
        named += 1;
        expect(base.has(name) || titles(patched).has(name), `${testCase.id}: ${name}`).toBe(true);
      }
    }
    expect(named).toBeGreaterThanOrEqual(4);
  });

  it('bugs have all four tags and a finding; clean cases have neither', () => {
    for (const testCase of corpus.cases) {
      if (testCase.type === 'bug') {
        expect(Object.keys(testCase.tags ?? {}).sort(), testCase.id).toEqual(['category', 'layer', 'probeType', 'severity']);
        expect(testCase.expect.outcome).toBe('finding');
        expect((testCase.expect.findings ?? []).length, testCase.id).toBeGreaterThan(0);
      } else {
        expect(testCase.tags, testCase.id).toBeUndefined();
        // a clean case is expected to have no finding; a dependency-change case may instead expect an inspection that is could-not-verify, with a stated status of the fast checks
        if (testCase.expect.outcome === 'could-not-verify') {
          expect(testCase.dependencyChange, testCase.id).toBeDefined();
          expect(testCase.expect.checks, testCase.id).toBeDefined();
        } else {
          expect(testCase.expect.outcome).toBe('no-finding');
        }
        expect(testCase.expect.findings ?? [], testCase.id).toEqual([]);
      }
    }
  });

  it('every bug id and folder name starts with bug-, every clean one with clean-', () => {
    for (const testCase of corpus.cases) expect(testCase.id.split('/')[1]?.startsWith(`${testCase.type}-`), testCase.id).toBe(true);
  });

  it('every patch applies cleanly to its base app (git apply --check)', async () => {
    for (const testCase of corpus.cases) {
      if (testCase.patchPath === null) continue;
      const app = corpus.apps.find((entry) => entry.name === testCase.app);
      const dir = appCopy(join(corpus.rootDir, app?.dir ?? ''));
      await runGit(['apply', '--check', testCase.patchPath], { cwd: dir });
    }
  });

  it('no patch touches the lockfile, files outside the app, or dependency fields, except the three dependency-change cases (which add slugify); only clean-version-bump (version) and the test-script case (scripts) otherwise touch package.json', async () => {
    for (const testCase of corpus.cases) {
      if (testCase.patchPath === null) continue;
      const patch = readFileSync(testCase.patchPath, 'utf8');
      const paths = patchPaths(patch);
      expect(paths.length, testCase.id).toBeGreaterThan(0);
      for (const path of paths) {
        expect(isInsideApp(path), `${testCase.id}: ${path}`).toBe(true);
        if (testCase.dependencyChange === undefined) expect(path, testCase.id).not.toBe('package-lock.json');
        expect(path, testCase.id).not.toMatch(/(^|\/)(node_modules|\.git)(\/|$)/);
      }
      const touchesPackageJson = paths.includes('package.json');
      if (testCase.dependencyChange !== undefined) {
        // the dependency-change cases change the lockfile and add exactly one dependency, slugify 1.6.6, to package.json
        expect(paths, testCase.id).toEqual(expect.arrayContaining(['package.json', 'package-lock.json']));
        const app = corpus.apps.find((entry) => entry.name === testCase.app);
        const appDir = join(corpus.rootDir, app?.dir ?? '');
        const dir = appCopy(appDir);
        await runGit(['apply', testCase.patchPath], { cwd: dir });
        const before = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
        const after = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
        expect(after.dependencies, testCase.id).toEqual({ ...before.dependencies, slugify: '1.6.6' });
        expect({ ...after, dependencies: before.dependencies }, testCase.id).toEqual(before);
        const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8')) as { packages: Record<string, { version?: string; dependencies?: Record<string, string> }> };
        expect(lock.packages['node_modules/slugify']?.version, testCase.id).toBe('1.6.6');
        expect(lock.packages['']?.dependencies, testCase.id).toEqual(after.dependencies);
        continue;
      }
      const mayTouch = testCase.id === 'notes-app/clean-version-bump' || testCase.id === 'ts-utils/bug-test-script-skips-failing-test';
      expect(touchesPackageJson, testCase.id).toBe(mayTouch);
      if (touchesPackageJson) {
        const app = corpus.apps.find((entry) => entry.name === testCase.app);
        const appDir = join(corpus.rootDir, app?.dir ?? '');
        const dir = appCopy(appDir);
        await runGit(['apply', testCase.patchPath], { cwd: dir });
        const before = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')) as Record<string, unknown>;
        const after = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>;
        if (testCase.id === 'notes-app/clean-version-bump') {
          expect(after.version).toBe('1.1.0');
          expect({ ...after, version: before.version }).toEqual(before); // only the version field changed
        } else {
          expect({ ...after, scripts: before.scripts }).toEqual(before); // only the scripts changed
          expect(after.scripts).not.toEqual(before.scripts);
        }
      }
    }
  });

  it('each app pins exact dependency versions and has a lockfile', () => {
    for (const app of corpus.apps) {
      const pkg = JSON.parse(readFileSync(join(corpus.rootDir, app.dir, 'package.json'), 'utf8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const pinned = { ...pkg.dependencies, ...pkg.devDependencies };
      expect(Object.keys(pinned).length, app.name).toBeGreaterThan(0);
      for (const version of Object.values(pinned)) expect(version).toMatch(/^\d+\.\d+\.\d+$/);
      if (app.name === 'ts-utils') {
        expect(pkg.dependencies).toBeUndefined();
        expect(pkg.devDependencies?.typescript).toMatch(/^5\./); // TypeScript 5.x: plain JavaScript, no native binary
        expect(Object.keys(pkg.devDependencies ?? {}).sort()).toEqual(['@types/node', 'typescript', 'vitest']);
      } else {
        expect(Object.keys(pkg.dependencies ?? {})).toHaveLength(1);
        expect(pkg.devDependencies).toBeUndefined();
      }
      expect(readFileSync(join(corpus.rootDir, app.dir, 'package-lock.json'), 'utf8')).toContain('lockfileVersion');
    }
  });
});
