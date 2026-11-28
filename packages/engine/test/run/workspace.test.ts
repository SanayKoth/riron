import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DepsMissingError, prepareRunWorkspace, removeRunWorkspace } from '../../src/run/index.js';
import { compareDependencies, findNodeModulesDirs } from '../../src/run/workspace.js';
import { makeTempDir } from '../helpers/git.js';
import { listFiles } from '../helpers/tree.js';
import { makeRunSetup, writeFiles } from '../helpers/run.js';

describe('prepareRunWorkspace', () => {
  it('clones the export to app/ and the project node_modules (also nested ones) into it', async () => {
    const setup = makeRunSetup({
      exportFiles: { 'src/a.txt': 'from export', 'packages/web/package.json': '{}' },
      projectFiles: {
        'packages/web/node_modules/webdep/index.js': 'web',
        'node_modules/fake-mod/node_modules/inner/index.js': 'inner',
        '.git/hooks/node_modules/ignored.js': 'x',
        'src/node_modules/deep/index.js': 'deep',
      },
    });
    const before = { export: listFiles(setup.exportDir), project: listFiles(setup.projectRoot) };
    const ws = await prepareRunWorkspace(setup);

    expect(ws.runDir).toBe(join(setup.home, 'runs', ws.runId));
    expect(ws.appRoot).toBe(join(ws.runDir, 'app'));
    expect(readFileSync(join(ws.appRoot, 'src/a.txt'), 'utf8')).toBe('from export');
    expect(readFileSync(join(ws.appRoot, 'node_modules/fake-mod/index.js'), 'utf8')).toContain('fake-mod-loaded');
    expect(readFileSync(join(ws.appRoot, 'node_modules/fake-mod/node_modules/inner/index.js'), 'utf8')).toBe('inner');
    expect(readFileSync(join(ws.appRoot, 'packages/web/node_modules/webdep/index.js'), 'utf8')).toBe('web');
    expect(readFileSync(join(ws.appRoot, 'src/node_modules/deep/index.js'), 'utf8')).toBe('deep');
    expect(existsSync(join(ws.appRoot, '.git'))).toBe(false);
    expect(ws.warnings).toEqual([]);

    // The copy is independent of the sources.
    writeFileSync(join(ws.appRoot, 'src/a.txt'), 'changed in the run copy');
    writeFileSync(join(ws.appRoot, 'node_modules/fake-mod/index.js'), 'changed');
    expect(readFileSync(join(setup.exportDir, 'src/a.txt'), 'utf8')).toBe('from export');
    expect(readFileSync(join(setup.projectRoot, 'node_modules/fake-mod/index.js'), 'utf8')).toContain('fake-mod-loaded');
    expect(listFiles(setup.exportDir)).toEqual(before.export);
    expect(listFiles(setup.projectRoot)).toEqual(before.project);

    await removeRunWorkspace(setup.home, ws.runDir);
    expect(existsSync(ws.runDir)).toBe(false);
  });

  it('gives every run its own folder', async () => {
    const setup = makeRunSetup();
    const [a, b] = await Promise.all([prepareRunWorkspace(setup), prepareRunWorkspace(setup)]);
    expect(a.runId).not.toBe(b.runId);
    expect(readdirSync(join(setup.home, 'runs')).sort()).toEqual([a.runId, b.runId].sort());
  });

  it('throws DepsMissingError, and creates nothing, when the project has no node_modules', async () => {
    const setup = makeRunSetup({ nodeModules: false });
    await expect(prepareRunWorkspace(setup)).rejects.toBeInstanceOf(DepsMissingError);
    expect(existsSync(join(setup.home, 'runs'))).toBe(false);
  });

  it('refuses an export or a home inside the project, and writes nothing there', async () => {
    const setup = makeRunSetup();
    const insideExport = join(setup.projectRoot, 'export');
    mkdirSync(insideExport);
    const before = listFiles(setup.projectRoot);
    await expect(prepareRunWorkspace({ ...setup, exportDir: insideExport })).rejects.toThrow(/inside the project/);
    await expect(prepareRunWorkspace({ ...setup, home: join(setup.projectRoot, '.riron') })).rejects.toThrow(/inside the project/);
    expect(listFiles(setup.projectRoot)).toEqual(before);
    expect(existsSync(join(setup.projectRoot, '.riron'))).toBe(false);
  });

  it('refuses an incomplete export', async () => {
    const setup = makeRunSetup({ exportFiles: { '.riron-incomplete': 'x' } });
    await expect(prepareRunWorkspace(setup)).rejects.toThrow(/incomplete/);
  });

  it('warns deps-mismatch when the lockfile or dependencies differ', async () => {
    const same = makeRunSetup({ exportFiles: { 'package-lock.json': '{"a":1}' }, projectFiles: { 'package-lock.json': '{"a":1}' } });
    expect((await prepareRunWorkspace(same)).warnings).toEqual([]);

    const lock = makeRunSetup({ exportFiles: { 'pnpm-lock.yaml': 'old' }, projectFiles: { 'pnpm-lock.yaml': 'new' } });
    expect((await prepareRunWorkspace(lock)).warnings).toEqual(['deps-mismatch: pnpm-lock.yaml differs between the export and the project']);

    const deps = makeRunSetup({
      exportFiles: { 'package.json': '{"dependencies":{"left-pad":"1.0.0"}}' },
      projectFiles: { 'package.json': '{"dependencies":{"left-pad":"2.0.0"}}' },
    });
    expect((await prepareRunWorkspace(deps)).warnings.join('\n')).toMatch(/deps-mismatch: package.json dependencies/);
  });
});

describe('compareDependencies', () => {
  it('ignores key order and non-dependency fields in package.json', () => {
    const a = makeTempDir();
    const b = makeTempDir();
    writeFiles(a, { 'package.json': '{"name":"a","dependencies":{"x":"1","y":"2"},"scripts":{"dev":"1"}}' });
    writeFiles(b, { 'package.json': '{"name":"b","dependencies":{"y":"2","x":"1"},"scripts":{"dev":"2"}}' });
    expect(compareDependencies(a, b)).toEqual([]);
  });

  it('reports a lockfile present on only one side', () => {
    const a = makeTempDir();
    const b = makeTempDir();
    writeFiles(a, { 'yarn.lock': 'x' });
    expect(compareDependencies(a, b)).toEqual(['deps-mismatch: yarn.lock differs between the export and the project']);
  });
});

describe('findNodeModulesDirs', () => {
  it('skips node_modules inside node_modules and .git, and symlinks', () => {
    const root = makeTempDir();
    writeFiles(root, {
      'node_modules/a/node_modules/b/x.js': '',
      'packages/p/node_modules/c/x.js': '',
      '.git/node_modules/z.js': '',
    });
    expect(findNodeModulesDirs(root)).toEqual(['node_modules', 'packages/p/node_modules']);
  });
});

describe('removeRunWorkspace', () => {
  it('only removes folders directly under <home>/runs/', async () => {
    const home = makeTempDir();
    const outside = makeTempDir();
    writeFiles(outside, { 'keep.txt': 'x' });
    await expect(removeRunWorkspace(home, outside)).rejects.toThrow(/refusing/);
    await expect(removeRunWorkspace(home, join(home, 'runs'))).rejects.toThrow(/refusing/);
    await expect(removeRunWorkspace(home, join(home, 'runs', 'a', 'b'))).rejects.toThrow(/refusing/);
    await expect(removeRunWorkspace(home, join(home, 'runs', '..', 'snapshots'))).rejects.toThrow(/refusing/);
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true);

    writeFiles(home, { 'runs/abc/app/f.txt': 'x' });
    await removeRunWorkspace(home, join(home, 'runs', 'abc'));
    expect(existsSync(join(home, 'runs', 'abc'))).toBe(false);
    expect(existsSync(join(home, 'runs'))).toBe(true);
  });
});
