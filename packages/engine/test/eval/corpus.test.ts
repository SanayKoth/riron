import { cpSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BASELINE_FOLDER, defaultCorpusDir, isInsideApp, loadCorpus, patchPaths, validateCorpusFile } from '../../src/eval/corpus.js';
import { runGit } from '../../src/git/run.js';
import { makeTempDir } from '../helpers/git.js';

const corpus = loadCorpus(defaultCorpusDir());

function appCopy(appDir: string): string {
  const dir = join(makeTempDir('riron-evalcopy-'), 'app');
  cpSync(appDir, dir, { recursive: true, filter: (source) => !source.includes('node_modules') });
  return dir;
}

describe('the real corpus (evals/)', () => {
  it('has the version and both apps, with valid recipes', () => {
    expect(corpus.version).toBe('v0');
    expect(corpus.apps.map((app) => app.name)).toEqual(['todo-api', 'notes-app']);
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

  it.each(['todo-api', 'notes-app'])('%s has 10 bugs, 10 clean changes and clean-baseline', (app) => {
    const cases = corpus.cases.filter((testCase) => testCase.app === app);
    expect(cases.filter((testCase) => testCase.type === 'bug')).toHaveLength(10);
    expect(cases.filter((testCase) => testCase.type === 'clean' && !testCase.id.endsWith(`/${BASELINE_FOLDER}`))).toHaveLength(10);
    expect(cases.filter((testCase) => testCase.id === `${app}/${BASELINE_FOLDER}`)).toHaveLength(1);
    expect(cases).toHaveLength(21);
  });

  it('bugs have all four tags and a finding; clean cases have neither', () => {
    for (const testCase of corpus.cases) {
      if (testCase.type === 'bug') {
        expect(Object.keys(testCase.tags ?? {}).sort(), testCase.id).toEqual(['category', 'layer', 'probeType', 'severity']);
        expect(testCase.expect.outcome).toBe('finding');
        expect((testCase.expect.findings ?? []).length, testCase.id).toBeGreaterThan(0);
      } else {
        expect(testCase.tags, testCase.id).toBeUndefined();
        expect(testCase.expect.outcome).toBe('no-finding');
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

  it('no patch touches the lockfile, files outside the app, or dependency fields; only clean-version-bump touches package.json', async () => {
    for (const testCase of corpus.cases) {
      if (testCase.patchPath === null) continue;
      const patch = readFileSync(testCase.patchPath, 'utf8');
      const paths = patchPaths(patch);
      expect(paths.length, testCase.id).toBeGreaterThan(0);
      for (const path of paths) {
        expect(isInsideApp(path), `${testCase.id}: ${path}`).toBe(true);
        expect(path, testCase.id).not.toBe('package-lock.json');
        expect(path, testCase.id).not.toMatch(/(^|\/)(node_modules|\.git)(\/|$)/);
      }
      const touchesPackageJson = paths.includes('package.json');
      expect(touchesPackageJson, testCase.id).toBe(testCase.id === 'notes-app/clean-version-bump');
      if (touchesPackageJson) {
        const app = corpus.apps.find((entry) => entry.name === testCase.app);
        const appDir = join(corpus.rootDir, app?.dir ?? '');
        const dir = appCopy(appDir);
        await runGit(['apply', testCase.patchPath], { cwd: dir });
        const before = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')) as Record<string, unknown>;
        const after = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>;
        expect(after.version).toBe('1.1.0');
        expect({ ...after, version: before.version }).toEqual(before); // only the version field changed
      }
    }
  });

  it('each app pins exact dependency versions and has a lockfile', () => {
    for (const app of corpus.apps) {
      const pkg = JSON.parse(readFileSync(join(corpus.rootDir, app.dir, 'package.json'), 'utf8')) as { dependencies: Record<string, string>; devDependencies?: unknown };
      expect(Object.keys(pkg.dependencies)).toHaveLength(1);
      for (const version of Object.values(pkg.dependencies)) expect(version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(pkg.devDependencies).toBeUndefined();
      expect(readFileSync(join(corpus.rootDir, app.dir, 'package-lock.json'), 'utf8')).toContain('lockfileVersion');
    }
  });
});
