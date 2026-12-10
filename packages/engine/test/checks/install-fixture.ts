import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { makeTempDir } from '../helpers/git.js';

/** A throwaway project (the installed tree) and the new version's export (its lockfile and package.json). */
export interface InstallFixture {
  project: string;
  exportDir: string;
}

export const setTime = (path: string, seconds: number): void => utimesSync(path, seconds, seconds);
/** Everything the fixtures write is dated here, so mtimes are exact; the hidden lockfile is the newest. */
export const BASE_TIME = 1_700_000_000;

const writeJson = (path: string, value: unknown): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
};

// ---- npm ----

export interface NpmEntry {
  version: string;
  resolved?: string;
  integrity?: string;
  optional?: boolean;
  link?: boolean;
}

export interface NpmSpec {
  /** Lockfile `packages` entries by path (`node_modules/express`), without the root. */
  packages: Record<string, NpmEntry>;
  /** package.json `dependencies`; the lockfile root lists the same. Default: every top-level entry. */
  dependencies?: Record<string, string>;
}

const nameOf = (path: string): string => path.replace(/^(?:.*\/)?node_modules\//, '');

export function npmLockfile(spec: NpmSpec): Record<string, unknown> {
  const dependencies = spec.dependencies ?? Object.fromEntries(Object.keys(spec.packages).filter((path) => path.split('node_modules/').length === 2).map((path) => [nameOf(path), spec.packages[path]?.version]));
  return { name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'app', version: '1.0.0', dependencies }, ...spec.packages } };
}

/** The project's installed tree for `spec`: package folders, the hidden lockfile, mtimes (folders older than the hidden lockfile). */
export function npmFixture(spec: NpmSpec, hidden: 'same' | Record<string, unknown> | null = 'same', onDisk: Record<string, string | null> = {}, extraFiles = 0): InstallFixture {
  const project = makeTempDir('riron-install-project-');
  const exportDir = makeTempDir('riron-install-export-');
  const lock = npmLockfile(spec);
  const pkg = { name: 'app', version: '1.0.0', dependencies: (lock.packages as Record<string, { dependencies: unknown }>)['']?.dependencies };
  for (const dir of [project, exportDir]) {
    writeJson(join(dir, 'package.json'), pkg);
    writeJson(join(dir, 'package-lock.json'), lock);
  }
  for (const [path, entry] of Object.entries(spec.packages)) {
    const version = path in onDisk ? onDisk[path] : entry.version;
    if (version === null || version === undefined) continue;
    writeJson(join(project, path, 'package.json'), { name: nameOf(path), version });
    for (let n = 0; n < extraFiles; n += 1) writeFileSync(join(project, path, `file-${n}.js`), `module.exports = ${n};\n`);
    setTime(join(project, path), BASE_TIME - 100);
  }
  mkdirSync(join(project, 'node_modules'), { recursive: true });
  // creating a nested folder touches its parent: date every folder once all of them exist
  for (const path of Object.keys(spec.packages)) {
    for (let at = path.indexOf('/'); at !== -1 || path.length > 0; at = path.indexOf('/', at + 1)) {
      const folder = join(project, at === -1 ? path : path.slice(0, at));
      if (existsSync(folder)) setTime(folder, BASE_TIME - 100);
      if (at === -1) break;
    }
  }
  for (const scope of ['node_modules/@scope']) if (existsSync(join(project, scope))) setTime(join(project, scope), BASE_TIME - 100);
  setTime(join(project, 'node_modules'), BASE_TIME - 100);
  if (hidden !== null) {
    const content = hidden === 'same' ? { ...lock, packages: Object.fromEntries(Object.entries(lock.packages as Record<string, unknown>).filter(([path, entry]) => path !== '' && !((entry as NpmEntry).optional === true && !existsSync(join(project, path))))) } : hidden;
    writeJson(join(project, 'node_modules', '.package-lock.json'), content);
    setTime(join(project, 'node_modules', '.package-lock.json'), BASE_TIME);
  }
  return { project, exportDir };
}

export const hiddenOf = (fixture: InstallFixture): { packages: Record<string, unknown> } => JSON.parse(readFileSync(join(fixture.project, 'node_modules', '.package-lock.json'), 'utf8')) as { packages: Record<string, unknown> };

// ---- pnpm ----

export interface PnpmSpec {
  /** importer path -> direct dependencies (name -> installed version) */
  importers: Record<string, Record<string, string>>;
  /** Added to each package's integrity, to make a "different integrity" tree. */
  integritySalt?: string;
}

const specifierOf = (version: string): string => `^${version}`;

/** The lockfile text. `layout: 'project'` has the environment document and a different order of sections than the installed one. */
export function pnpmLockText(spec: PnpmSpec, layout: 'project' | 'current', salt = ''): string {
  const all = new Set<string>();
  for (const deps of Object.values(spec.importers)) for (const [name, version] of Object.entries(deps)) all.add(`${name}@${version}`);
  const keys = [...all].sort();
  const quote = (key: string): string => (key.startsWith('@') ? `'${key}'` : key);
  const importers = Object.entries(spec.importers)
    .map(([path, deps]) => {
      const names = Object.entries(deps);
      if (names.length === 0) return `  ${path}: {}\n`;
      return `  ${path}:\n    dependencies:\n${names.map(([name, version]) => `      ${quote(name)}:\n        specifier: ${specifierOf(version)}\n        version: ${version}\n`).join('')}`;
    })
    .join('\n');
  const packages = keys.map((key) => `  ${quote(key)}:\n    resolution: {integrity: sha512-${Buffer.from(key + salt).toString('base64')}}\n    engines: {node: '>=18'}\n`).join('\n');
  const snapshots = keys.map((key) => `  ${quote(key)}: {}\n`).join('\n');
  const head = "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\n";
  if (layout === 'current') return `${head}importers:\n\n${importers}\npackages:\n\n${packages}\nsnapshots:\n\n${snapshots}`;
  const env = "---\nlockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    configDependencies: {}\n    packageManagerDependencies:\n      pnpm:\n        specifier: 12.21.0\n        version: 12.21.0\n\npackages:\n\n  pnpm@12.21.0:\n    resolution: {integrity: sha512-pnpm}\n    hasBin: true\n\nsnapshots:\n\n  pnpm@12.21.0: {}\n\n";
  return `${env}---\n${head}importers:\n\n${importers}\npackages:\n\n${packages}\nsnapshots:\n\n${snapshots}`;
}

export interface PnpmOptions {
  /** The installed lockfile's spec when it differs from the project's. */
  installed?: PnpmSpec;
  modulesYaml?: Record<string, unknown>;
  /** Seconds the .modules.yaml is older than the installed lockfile (default: 0.007, as pnpm writes them). */
  modulesOlderBy?: number;
  /** Importers whose node_modules is not created. */
  noNodeModules?: string[];
  /** `importer/name` -> the version actually on disk. */
  onDisk?: Record<string, string>;
}

/** A pnpm project: `pnpm-lock.yaml` (and the package.json files) in the export, the installed tree in the project. */
export function pnpmFixture(spec: PnpmSpec, options: PnpmOptions = {}): InstallFixture {
  const project = makeTempDir('riron-install-project-');
  const exportDir = makeTempDir('riron-install-export-');
  writeFileSync(join(exportDir, 'pnpm-lock.yaml'), pnpmLockText(spec, 'project', spec.integritySalt));
  writeFileSync(join(project, 'pnpm-lock.yaml'), pnpmLockText(spec, 'project', spec.integritySalt));
  for (const [path, deps] of Object.entries(spec.importers)) {
    const pkg = { name: path === '.' ? 'root' : path, version: '1.0.0', dependencies: Object.fromEntries(Object.entries(deps).map(([name, version]) => [name, specifierOf(version)])) };
    for (const dir of [project, exportDir]) writeJson(join(dir, path, 'package.json'), pkg);
  }
  const installed = options.installed ?? spec;
  mkdirSync(join(project, 'node_modules', '.pnpm'), { recursive: true });
  const lockPath = join(project, 'node_modules', '.pnpm', 'lock.yaml');
  writeFileSync(lockPath, pnpmLockText(installed, 'current', installed.integritySalt));
  setTime(lockPath, BASE_TIME);
  const modulesPath = join(project, 'node_modules', '.modules.yaml');
  writeFileSync(modulesPath, JSON.stringify({ layoutVersion: 5, nodeLinker: 'isolated', pendingBuilds: [], ...options.modulesYaml }));
  setTime(modulesPath, BASE_TIME - (options.modulesOlderBy ?? 0.007));
  for (const [path, deps] of Object.entries(installed.importers)) {
    if (options.noNodeModules?.includes(path)) continue;
    for (const [name, version] of Object.entries(deps)) {
      const real = join(project, 'node_modules', '.pnpm', `${name.replace('/', '+')}@${version}`, 'node_modules', name);
      writeJson(join(real, 'package.json'), { name, version: options.onDisk?.[`${path}/${name}`] ?? version });
      const link = join(project, path, 'node_modules', name);
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(real, link);
    }
  }
  return { project, exportDir };
}

export const removeFile = (path: string): void => rmSync(path, { force: true, recursive: true });

/**
 * Guard for every package-manager command a test runs: the working folder must be an absolute path
 * inside the OS temp folder (after symlinks), never the repository. Throws before anything is run.
 */
export function assertUnderTmpdir(cwd: string): void {
  if (!isAbsolute(cwd)) throw new Error(`refusing to run a package manager: the working folder ${JSON.stringify(cwd)} is not an absolute path`);
  const root = realpathSync(tmpdir());
  let real: string;
  try {
    real = realpathSync(cwd);
  } catch {
    throw new Error(`refusing to run a package manager: the working folder ${cwd} does not exist`);
  }
  if (real !== root && !real.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)) {
    throw new Error(`refusing to run a package manager in ${real}: it is not inside the temp folder ${root}. Package managers run only in throwaway temp folders.`);
  }
}
