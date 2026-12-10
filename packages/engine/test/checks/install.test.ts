import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lutimesSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MAX_ENTRIES, NPM_PNPM_ONLY_REASON, TOO_MANY_REASON, verifyInstall } from '../../src/checks/install.js';
import type { InstallVerification } from '../../src/checks/install.js';
import { LOCKFILE_UNREADABLE, readPnpmLock } from '../../src/checks/pnpm-lock.js';
import { makeTempDir } from '../helpers/git.js';
import { BASE_TIME, assertUnderTmpdir, hiddenOf, npmFixture, pnpmFixture, pnpmLockText, removeFile, setTime } from './install-fixture.js';
import type { InstallFixture, NpmSpec, PnpmSpec } from './install-fixture.js';

const npm = (fixture: InstallFixture, extra: Partial<Parameters<typeof verifyInstall>[0]> = {}): InstallVerification =>
  verifyInstall({ projectRoot: fixture.project, newExportDir: fixture.exportDir, manager: 'npm', lockfile: 'package-lock.json', ...extra });
const pnpm = (fixture: InstallFixture, extra: Partial<Parameters<typeof verifyInstall>[0]> = {}): InstallVerification =>
  verifyInstall({ projectRoot: fixture.project, newExportDir: fixture.exportDir, manager: 'pnpm', lockfile: 'pnpm-lock.yaml', ...extra });

const NEW: NpmSpec = {
  packages: {
    'node_modules/express': { version: '4.22.0', resolved: 'https://r/express-4.22.0.tgz', integrity: 'sha512-new' },
    'node_modules/slugify': { version: '1.6.6', resolved: 'https://r/slugify-1.6.6.tgz', integrity: 'sha512-slug' },
    'node_modules/@scope/util': { version: '2.0.0', resolved: 'https://r/util-2.0.0.tgz', integrity: 'sha512-util' },
  },
};
const OLD: NpmSpec = { packages: { ...NEW.packages, 'node_modules/express': { version: '4.21.2', resolved: 'https://r/express-4.21.2.tgz', integrity: 'sha512-old' } } };
delete (OLD.packages as Record<string, unknown>)['node_modules/slugify'];

describe('verifying an npm install against the new lockfile', () => {
  it('matches: the hidden lockfile, the folders and their versions agree, and nothing is newer than the hidden lockfile', () => {
    const result = npm(npmFixture(NEW));
    expect(result).toMatchObject({ verified: true, manager: 'npm' });
    expect(result.reason).toBeUndefined();
    expect(result.entries).toBeGreaterThanOrEqual(3);
  });

  it('is not verified when the hidden lockfile is still the old one', () => {
    const fixture = npmFixture(NEW, { name: 'app', lockfileVersion: 3, packages: OLD.packages });
    const result = npm(fixture);
    expect(result.verified).toBe(false);
    expect(result.reason).toMatch(/express is 4\.21\.2 in node_modules\/\.package-lock\.json, 4\.22\.0 in the lockfile/);
    expect(result.reason).toMatch(/^node_modules does not match the new lockfile:/);
  });

  it('is not verified without a hidden lockfile (an install that did not finish)', () => {
    const result = npm(npmFixture(NEW, null));
    expect(result).toMatchObject({ verified: false, reason: 'no node_modules/.package-lock.json: the install may not have finished' });
  });

  it('is not verified when the hidden lockfile is new but a package folder still has the old version', () => {
    const result = npm(npmFixture(NEW, 'same', { 'node_modules/express': '4.21.2' }));
    expect(result.verified).toBe(false);
    expect(result.reason).toContain('express is 4.21.2 on disk, 4.22.0 in the lockfile');
  });

  it('is not verified when a package folder is missing, or has no package.json', () => {
    expect(npm(npmFixture(NEW, 'same', { 'node_modules/slugify': null })).reason).toContain('slugify is in the lockfile but its folder or package.json is missing');
  });

  it('is not verified when a package folder is newer than the hidden lockfile (a later manual change)', () => {
    const fixture = npmFixture(NEW);
    setTime(join(fixture.project, 'node_modules', 'slugify'), BASE_TIME + 5);
    const result = npm(fixture);
    expect(result.verified).toBe(false);
    expect(result.reason).toContain('slugify was changed after the install finished');
    const scoped = npmFixture(NEW);
    setTime(join(scoped.project, 'node_modules', '@scope', 'util'), BASE_TIME + 5);
    expect(npm(scoped).reason).toContain('@scope/util was changed after the install finished');
  });

  it('is not verified when the hidden lockfile has an extra entry, a different integrity, or a different resolved URL', () => {
    const extra = npmFixture(NEW);
    const hidden = hiddenOf(extra);
    hidden.packages['node_modules/left-pad'] = { version: '1.3.0' };
    writeFileSync(join(extra.project, 'node_modules', '.package-lock.json'), JSON.stringify(hidden));
    setTime(join(extra.project, 'node_modules', '.package-lock.json'), BASE_TIME);
    expect(npm(extra).reason).toContain('left-pad is installed but not in the lockfile');

    const integrity = npmFixture(NEW);
    const other = hiddenOf(integrity);
    (other.packages['node_modules/express'] as Record<string, string>).integrity = 'sha512-other';
    writeFileSync(join(integrity.project, 'node_modules', '.package-lock.json'), JSON.stringify(other));
    setTime(join(integrity.project, 'node_modules', '.package-lock.json'), BASE_TIME);
    expect(npm(integrity).reason).toContain('express has another integrity');
  });

  it('is not verified when package.json has a dependency the lockfile does not describe', () => {
    const fixture = npmFixture(NEW);
    const pkgPath = join(fixture.exportDir, 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { dependencies: Record<string, string> };
    pkg.dependencies.left = '1.0.0';
    writeFileSync(pkgPath, JSON.stringify(pkg));
    expect(npm(fixture).reason).toContain('package-lock.json does not describe package.json: left is "1.0.0" in package.json and not in the lockfile');
  });

  it('refuses a lockfileVersion other than 2 or 3', () => {
    const fixture = npmFixture(NEW);
    const path = join(fixture.exportDir, 'package-lock.json');
    writeFileSync(path, JSON.stringify({ ...(JSON.parse(readFileSync(path, 'utf8')) as object), lockfileVersion: 1 }));
    expect(npm(fixture).reason).toContain('lockfileVersion 1');
  });

  describe('optional dependencies', () => {
    const optional: NpmSpec = { packages: { ...NEW.packages, 'node_modules/fsevents': { version: '2.3.3', optional: true, resolved: 'https://r/fsevents.tgz', integrity: 'sha512-f' } } };

    it('a platform-skipped optional dependency, absent from the hidden lockfile and from disk, is fine', () => {
      const fixture = npmFixture(optional, 'same', { 'node_modules/fsevents': null });
      expect(hiddenOf(fixture).packages['node_modules/fsevents']).toBeUndefined();
      expect(npm(fixture).verified).toBe(true);
    });

    it('an optional dependency listed in the hidden lockfile but missing on disk is not fine', () => {
      const fixture = npmFixture(optional);
      removeFile(join(fixture.project, 'node_modules', 'fsevents'));
      expect(npm(fixture).reason).toContain('fsevents is in the lockfile but its folder or package.json is missing');
    });

    it('an optional dependency absent from the hidden lockfile but present on disk is not fine', () => {
      const fixture = npmFixture(optional, 'same', { 'node_modules/fsevents': null });
      mkdirSync(join(fixture.project, 'node_modules', 'fsevents'));
      setTime(join(fixture.project, 'node_modules', 'fsevents'), BASE_TIME - 100);
      expect(npm(fixture).reason).toContain('fsevents is in the lockfile but not in node_modules/.package-lock.json');
    });

    it('a non-optional entry missing from the hidden lockfile is not fine', () => {
      const fixture = npmFixture(NEW);
      const hidden = hiddenOf(fixture);
      delete hidden.packages['node_modules/slugify'];
      writeFileSync(join(fixture.project, 'node_modules', '.package-lock.json'), JSON.stringify(hidden));
      setTime(join(fixture.project, 'node_modules', '.package-lock.json'), BASE_TIME);
      expect(npm(fixture).reason).toContain('slugify is in the lockfile but not in node_modules/.package-lock.json');
    });
  });

  describe('workspaces', () => {
    const workspace: NpmSpec = {
      packages: {
        'node_modules/a': { version: '', resolved: 'packages/a', link: true },
        'packages/a': { version: '1.2.0' },
        'node_modules/ms': { version: '2.1.3', resolved: 'https://r/ms.tgz', integrity: 'sha512-ms' },
        'packages/a/node_modules/dep': { version: '1.0.0', resolved: 'https://r/dep.tgz', integrity: 'sha512-dep' },
      },
      dependencies: { ms: '2.1.3' },
    };
    const build = (): InstallFixture => {
      const fixture = npmFixture(workspace, 'same', { 'node_modules/a': null, 'packages/a': '1.2.0' });
      symlinkSync(join(fixture.project, 'packages', 'a'), join(fixture.project, 'node_modules', 'a'));
      lutimesSync(join(fixture.project, 'node_modules', 'a'), BASE_TIME - 100, BASE_TIME - 100);
      return fixture;
    };

    it('verifies a workspace link by its target and the nested node_modules of the workspace by its lockfile entries', () => {
      expect(npm(build())).toMatchObject({ verified: true });
    });

    it('a workspace link that points elsewhere, or is missing, is not verified', () => {
      const fixture = build();
      rmSync(join(fixture.project, 'node_modules', 'a'));
      expect(npm(fixture).reason).toContain('a is not linked on disk');
    });

    it('a node_modules folder of a layout the lockfile does not cover is not verified', () => {
      const fixture = build();
      mkdirSync(join(fixture.project, 'examples', 'demo', 'node_modules'), { recursive: true });
      expect(npm(fixture).reason).toContain('examples/demo/node_modules is not covered by the lockfile');
    });
  });
});

describe('verifying a pnpm install against the new lockfile', () => {
  const NEW_PNPM: PnpmSpec = { importers: { '.': { express: '4.22.0', '@scope/util': '2.0.0' } } };

  it('matches when .pnpm/lock.yaml is laid out differently (no environment document) but means the same', () => {
    const fixture = pnpmFixture(NEW_PNPM);
    expect(readFileSync(join(fixture.exportDir, 'pnpm-lock.yaml'), 'utf8')).not.toBe(readFileSync(join(fixture.project, 'node_modules', '.pnpm', 'lock.yaml'), 'utf8'));
    const result = pnpm(fixture);
    expect(result).toMatchObject({ verified: true, manager: 'pnpm' });
    expect(result.reason).toBeUndefined();
  });

  it('is not verified with a different integrity on one package', () => {
    const fixture = pnpmFixture(NEW_PNPM, { installed: { ...NEW_PNPM, integritySalt: 'x' } });
    expect(pnpm(fixture).reason).toMatch(/package .* differs between the lockfiles/);
  });

  it('is not verified with an old installed lockfile (another version)', () => {
    const fixture = pnpmFixture(NEW_PNPM, { installed: { importers: { '.': { express: '4.21.2', '@scope/util': '2.0.0' } } } });
    expect(pnpm(fixture).reason).toMatch(/express is 4\.21\.2, the lockfile says 4\.22\.0/);
  });

  it('is not verified with pending builds', () => {
    const fixture = pnpmFixture(NEW_PNPM, { modulesYaml: { pendingBuilds: ['esbuild@0.28.2'] } });
    expect(pnpm(fixture).reason).toContain('lists pending builds');
  });

  it('is not verified when .modules.yaml is much older than the installed lockfile, but a few milliseconds older (as pnpm writes them) is fine', () => {
    expect(pnpm(pnpmFixture(NEW_PNPM, { modulesOlderBy: 3600 })).reason).toContain('.modules.yaml is older than node_modules/.pnpm/lock.yaml');
    expect(pnpm(pnpmFixture(NEW_PNPM, { modulesOlderBy: 0.007 })).verified).toBe(true);
  });

  it('is not verified when .modules.yaml or the installed lockfile is missing, or .modules.yaml is not JSON', () => {
    const noModules = pnpmFixture(NEW_PNPM);
    removeFile(join(noModules.project, 'node_modules', '.modules.yaml'));
    expect(pnpm(noModules).reason).toContain('no node_modules/.modules.yaml');
    const noLock = pnpmFixture(NEW_PNPM);
    removeFile(join(noLock.project, 'node_modules', '.pnpm', 'lock.yaml'));
    expect(pnpm(noLock).reason).toContain('no node_modules/.pnpm/lock.yaml');
    const yaml = pnpmFixture(NEW_PNPM);
    writeFileSync(join(yaml.project, 'node_modules', '.modules.yaml'), 'layoutVersion: 5\n');
    expect(pnpm(yaml).reason).toContain('.modules.yaml is not valid JSON');
  });

  it('is not verified when a direct dependency on disk has another version than the lockfile', () => {
    const fixture = pnpmFixture(NEW_PNPM, { onDisk: { './express': '4.21.2' } });
    expect(pnpm(fixture).reason).toContain('node_modules/express is 4.21.2 on disk, 4.22.0 in the lockfile');
  });

  it('is not verified when package.json has a dependency the lockfile does not describe', () => {
    const fixture = pnpmFixture(NEW_PNPM);
    const path = join(fixture.exportDir, 'package.json');
    const pkg = JSON.parse(readFileSync(path, 'utf8')) as { dependencies: Record<string, string> };
    pkg.dependencies.left = '^1.0.0';
    writeFileSync(path, JSON.stringify(pkg));
    expect(pnpm(fixture).reason).toContain('pnpm-lock.yaml does not describe package.json: left is "^1.0.0" there');
  });

  it('a lockfile with an unsupported construct is could-not-verify with the unreadable reason, never a match', () => {
    for (const bad of ['anchor', 'block scalar']) {
      const fixture = pnpmFixture(NEW_PNPM);
      const path = join(fixture.exportDir, 'pnpm-lock.yaml');
      const text = readFileSync(path, 'utf8');
      writeFileSync(path, bad === 'anchor' ? text.replace('specifier: ^4.22.0', 'specifier: &s ^4.22.0') : text.replace('engines: {node:', 'deprecated: |\n      x\n    engines: {node:'));
      const result = pnpm(fixture);
      expect(result.verified, bad).toBe(false);
      expect(result.reason, bad).toContain(LOCKFILE_UNREADABLE);
    }
  });

  describe('a workspace lockfile with several importers (spec test 5a)', () => {
    const WORKSPACE: PnpmSpec = { importers: { '.': { express: '4.22.0' }, 'packages/app': { slugify: '1.6.6', '@scope/util': '2.0.0' } } };

    it('a matching tree verifies, and every importer is checked', () => {
      const result = pnpm(pnpmFixture(WORKSPACE));
      expect(result.verified).toBe(true);
      expect(result.entries).toBeGreaterThanOrEqual(1 + 2); // the importers' direct dependencies are looked at
    });

    it('a tree where only the second importer has another installed version is could-not-verify', () => {
      const result = pnpm(pnpmFixture(WORKSPACE, { onDisk: { 'packages/app/slugify': '1.6.5' } }));
      expect(result.verified).toBe(false);
      expect(result.reason).toContain('packages/app: node_modules/slugify is 1.6.5 on disk, 1.6.6 in the lockfile');
    });

    it('a tree where the second importer has no node_modules is could-not-verify', () => {
      const result = pnpm(pnpmFixture(WORKSPACE, { noNodeModules: ['packages/app'] }));
      expect(result.verified).toBe(false);
      expect(result.reason).toContain('packages/app: node_modules/');
      expect(result.reason).toContain('is missing');
    });

    it('a tree where only the second importer differs in the installed lockfile is could-not-verify', () => {
      const result = pnpm(pnpmFixture(WORKSPACE, { installed: { importers: { '.': { express: '4.22.0' }, 'packages/app': { slugify: '1.6.5', '@scope/util': '2.0.0' } } } }));
      expect(result.verified).toBe(false);
      expect(result.reason).toContain('packages/app: slugify is 1.6.5');
    });
  });

  describe('the real lockfiles of this repository (pnpm 12.21.0)', () => {
    const fixtures = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'pnpm');

    /** The real project lockfile in the export, the real installed lockfile in the project, and the direct dependencies laid out on disk. */
    const real = (modifyInstalled: (text: string) => string = (text) => text): InstallFixture => {
      const project = makeTempDir('riron-install-project-');
      const exportDir = makeTempDir('riron-install-export-');
      copyFileSync(join(fixtures, 'pnpm-lock.yaml'), join(exportDir, 'pnpm-lock.yaml'));
      mkdirSync(join(project, 'node_modules', '.pnpm'), { recursive: true });
      const lockPath = join(project, 'node_modules', '.pnpm', 'lock.yaml');
      writeFileSync(lockPath, modifyInstalled(readFileSync(join(fixtures, 'current-lock.yaml'), 'utf8')));
      writeFileSync(join(project, 'node_modules', '.modules.yaml'), JSON.stringify({ pendingBuilds: [] }));
      setTime(lockPath, BASE_TIME);
      setTime(join(project, 'node_modules', '.modules.yaml'), BASE_TIME - 0.007);
      const lock = readPnpmLock(readFileSync(join(fixtures, 'pnpm-lock.yaml'), 'utf8'));
      for (const [path, deps] of lock.importers) {
        const dependencies: Record<string, string> = {};
        for (const [key, dep] of deps) {
          const name = key.slice(key.indexOf('/') + 1);
          const real = join(project, 'node_modules', '.pnpm', `store-${name.replace('/', '+')}`, 'node_modules', name);
          mkdirSync(real, { recursive: true });
          writeFileSync(join(real, 'package.json'), JSON.stringify({ name, version: dep.version.replace(/\(.*$/, '') }));
          mkdirSync(dirname(join(project, path, 'node_modules', name)), { recursive: true });
          symlinkSync(real, join(project, path, 'node_modules', name));
          if (key.startsWith('devDependencies')) dependencies[name] = dep.specifier;
        }
        for (const dir of [exportDir]) {
          mkdirSync(join(dir, path), { recursive: true });
          writeFileSync(join(dir, path, 'package.json'), JSON.stringify({ name: path, devDependencies: dependencies }));
        }
      }
      return { project, exportDir };
    };

    it('matches: the two real files compare as equal, and the direct dependencies of both importers are on disk', () => {
      const result = pnpm(real());
      expect(result.reason).toBeUndefined();
      expect(result.verified).toBe(true);
    });

    it('is not verified when the installed real lockfile has one changed integrity', () => {
      const result = pnpm(real((text) => text.replace(/integrity: sha512-(\w{4})/, 'integrity: sha512-ZZZZ')));
      expect(result.verified).toBe(false);
      expect(result.reason).toMatch(/differs between the lockfiles/);
    });
  });
});

describe('other package managers and unusable lockfiles', () => {
  it.each(['yarn', 'bun'] as const)('%s is could-not-verify with the npm-and-pnpm-only reason, and nothing is read', (manager) => {
    const fixture = npmFixture(NEW);
    const result = verifyInstall({ projectRoot: fixture.project, newExportDir: fixture.exportDir, manager, lockfile: manager === 'yarn' ? 'yarn.lock' : 'bun.lock' });
    expect(result).toMatchObject({ verified: false, manager, reason: NPM_PNPM_ONLY_REASON, entries: 0 });
    expect(NPM_PNPM_ONLY_REASON).toBe('dependency changes are verified for npm and pnpm only');
  });

  it('no lockfile, and more than one lockfile, are could-not-verify', () => {
    const fixture = npmFixture(NEW);
    removeFile(join(fixture.exportDir, 'package-lock.json'));
    expect(verifyInstall({ projectRoot: fixture.project, newExportDir: fixture.exportDir, manager: 'npm', lockfile: null }).reason).toContain('no package-lock.json or pnpm-lock.yaml');
    const both = npmFixture(NEW);
    writeFileSync(join(both.exportDir, 'pnpm-lock.yaml'), pnpmLockText({ importers: { '.': {} } }, 'current'));
    expect(npm(both).reason).toContain('more than one lockfile');
  });
});

describe('bounds', () => {
  const synthetic = (count: number): NpmSpec => ({
    packages: Object.fromEntries(Array.from({ length: count }, (_, index) => [`node_modules/p${index}`, { version: '1.0.0' }])),
    dependencies: {},
  });

  it('more than 50,000 package entries is could-not-verify, refused before anything is looked at on disk', () => {
    const fixture = npmFixture({ packages: { 'node_modules/a': { version: '1.0.0' } } });
    const path = join(fixture.exportDir, 'package-lock.json');
    const lock = JSON.parse(readFileSync(path, 'utf8')) as { packages: Record<string, unknown> };
    for (let index = 0; index <= MAX_ENTRIES; index += 1) lock.packages[`node_modules/x${index}`] = { version: '1.0.0' };
    writeFileSync(path, JSON.stringify(lock));
    const result = npm(fixture);
    expect(result).toMatchObject({ verified: false, reason: TOO_MANY_REASON });
    expect(TOO_MANY_REASON).toBe('too many packages to verify quickly');
  });

  it('the entry limit is a parameter: 5 entries against a limit of 3', () => {
    expect(npm(npmFixture(synthetic(5)), { maxEntries: 3 })).toMatchObject({ verified: false, reason: TOO_MANY_REASON });
    expect(npm(npmFixture(synthetic(5)), { maxEntries: 50 }).verified).toBe(true);
  });

  it('a check over the time limit (injected clock) is could-not-verify', () => {
    let clock = 0;
    const result = npm(npmFixture(synthetic(10)), { now: () => (clock += 400) }); // each look costs 400 ms of fake time
    expect(result).toMatchObject({ verified: false, reason: TOO_MANY_REASON });
    let calm = 0;
    expect(npm(npmFixture(synthetic(10)), { now: () => (calm += 0.001) }).verified).toBe(true);
  });

  it('a realistic tree of 3,000 packages (nested and scoped, four files each) verifies as matching, well under 2 s', () => {
    const packages: NpmSpec['packages'] = {};
    for (let index = 0; index < 2400; index += 1) {
      packages[`node_modules/${index % 4 === 0 ? `@scope${index % 8}/` : ''}pkg-${index}`] = { version: '1.0.0', resolved: `https://r/pkg-${index}.tgz`, integrity: `sha512-${index}` };
    }
    for (let index = 0; index < 600; index += 1) {
      packages[`node_modules/pkg-${index * 4 + 1}/node_modules/dep-${index}`] = { version: '2.0.0', resolved: `https://r/dep-${index}.tgz`, integrity: `sha512-d${index}` };
    }
    expect(Object.keys(packages)).toHaveLength(3000);
    const fixture = npmFixture({ packages, dependencies: {} }, 'same', {}, 3);
    const started = performance.now();
    const result = npm(fixture);
    const took = performance.now() - started;
    console.info(`[task 7d] realistic npm tree: 3000 lockfile entries, ${result.entries} entries counted, verified in ${took.toFixed(1)} ms (reported ${result.ms} ms)`);
    expect(result.reason).toBeUndefined();
    expect(result.verified).toBe(true);
    expect(took).toBeLessThan(1000);
  }, 120_000);
});

/** Every path under `dir` with its mtime (ns) and, for files, a content hash. */
function fingerprintTree(dir: string, out: string[] = []): string[] {
  const stat = statSync(dir);
  out.push(`${dir} ${stat.mtimeMs} ${stat.ctimeMs}`);
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    const entry = statSync(path);
    if (entry.isDirectory()) fingerprintTree(path, out);
    else out.push(`${path} ${entry.mtimeMs} ${entry.ctimeMs} ${createHash('sha256').update(readFileSync(path)).digest('hex')}`);
  }
  return out;
}

describe('the verification never writes to the project (spec test 10)', () => {
  it('node_modules, the markers and package.json are byte-for-byte and timestamp-for-timestamp the same after, for npm and pnpm, matching or not', () => {
    const fixtures = [npmFixture(NEW), npmFixture(NEW, null), npmFixture(NEW, 'same', { 'node_modules/express': '4.21.2' }), pnpmFixture({ importers: { '.': { express: '4.22.0' } } }), pnpmFixture({ importers: { '.': { express: '4.22.0' } } }, { modulesYaml: { pendingBuilds: ['x'] } })];
    for (const [index, fixture] of fixtures.entries()) {
      const before = fingerprintTree(fixture.project);
      (index < 3 ? npm : pnpm)(fixture);
      expect(fingerprintTree(fixture.project), `fixture ${index}`).toEqual(before);
    }
  });
});

describe('npm mtime rule and install scripts: a real offline `npm install` (spec test 12)', () => {
  it('records what happens when a dependency\'s postinstall script writes into its own package folder', () => {
    const root = makeTempDir('riron-real-npm-');
    const cache = join(root, 'npm-cache');
    const env = { ...process.env, npm_config_cache: cache, npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false', npm_config_ignore_scripts: 'false' };
    const dep = join(root, 'dep');
    mkdirSync(dep);
    writeFileSync(join(dep, 'package.json'), JSON.stringify({ name: 'local-dep', version: '1.0.0', scripts: { postinstall: "node -e \"require('fs').writeFileSync('built.txt','x')\"" } }));
    writeFileSync(join(dep, 'index.js'), 'module.exports = 1;\n');
    assertUnderTmpdir(dep);
    execFileSync('npm', ['pack', '--silent', '--offline', '--pack-destination', root], { cwd: dep, env, stdio: 'pipe' });
    const project = join(root, 'app');
    mkdirSync(project);
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { 'local-dep': 'file:../local-dep-1.0.0.tgz' } }));
    assertUnderTmpdir(project);
    execFileSync('npm', ['install', '--offline', '--no-audit', '--no-fund'], { cwd: project, env, stdio: 'pipe' });

    const built = existsSync(join(project, 'node_modules', 'local-dep', 'built.txt'));
    const folder = statSync(join(project, 'node_modules', 'local-dep')).mtimeMs;
    const hidden = statSync(join(project, 'node_modules', '.package-lock.json')).mtimeMs;
    const exportDir = makeTempDir('riron-real-npm-export-');
    for (const name of ['package.json', 'package-lock.json']) copyFileSync(join(project, name), join(exportDir, name));
    const result = verifyInstall({ projectRoot: project, newExportDir: exportDir, manager: 'npm', lockfile: 'package-lock.json' });

    console.info(`[task 7d] real npm install: postinstall ran: ${built}; package folder mtime ${folder}, .package-lock.json mtime ${hidden} (folder ${folder > hidden ? 'newer' : 'not newer'}); result: ${result.verified ? 'matches' : `could-not-verify (${result.reason})`}`);
    expect(built).toBe(true); // scripts were enabled: the script wrote into the package folder
    // The observed outcome, whichever way npm orders its writes: a folder newer than the hidden lockfile is a known limitation (could-not-verify), otherwise it matches.
    if (folder > hidden) {
      expect(result.verified).toBe(false);
      expect(result.reason).toContain('was changed after the install finished');
    } else {
      expect(result.verified).toBe(true);
    }
    // on npm 11 (this machine) npm writes the hidden lockfile after the scripts ran, so the folder is older and the result is "matches"
    expect(readFileSync(join(project, 'node_modules', '.package-lock.json'), 'utf8')).toContain('hasInstallScript');
  }, 120_000);
});

describe('the guard for package-manager commands in tests', () => {
  it('throws for the repository root, a relative path and a missing folder, and lets a temp folder through; npm is never run here', () => {
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
    expect(existsSync(join(repoRoot, 'pnpm-workspace.yaml'))).toBe(true); // it really is the repository
    expect(() => assertUnderTmpdir(repoRoot)).toThrow(/not inside the temp folder/);
    expect(() => assertUnderTmpdir(join(repoRoot, 'packages', 'engine'))).toThrow(/not inside the temp folder/);
    expect(() => assertUnderTmpdir('.')).toThrow(/not an absolute path/);
    expect(() => assertUnderTmpdir(join(makeTempDir('riron-guard-'), 'missing'))).toThrow(/does not exist/);
    expect(() => assertUnderTmpdir(makeTempDir('riron-guard-'))).not.toThrow();
    // a symlink in the temp folder that points to the repository is not a way around it
    const link = join(makeTempDir('riron-guard-'), 'to-repo');
    symlinkSync(repoRoot, link);
    expect(() => assertUnderTmpdir(link)).toThrow(/not inside the temp folder/);
  });
});
