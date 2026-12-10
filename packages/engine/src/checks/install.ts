import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { PackageManager } from '../run/recipe.js';
import { LOCKFILES, findNodeModulesDirs } from '../run/workspace.js';
import { UnsupportedLockfile, comparePnpmLocks, readPnpmLock } from './pnpm-lock.js';
import type { PnpmLock } from './pnpm-lock.js';

/**
 * Whether the project's installed `node_modules` is what the new lockfile describes (Task 7d, §3).
 * Read-only: it stats and reads, never writes, never runs an install. It counts package entries
 * (lockfile entries plus package folders looked at), never files inside packages, and gives up
 * after `MAX_ENTRIES` entries or `MAX_MS` milliseconds.
 */
export const MAX_ENTRIES = 50_000;
export const MAX_MS = 2000;
/** A lockfile this big could not be read within the time limit. */
const MAX_LOCKFILE_BYTES = 30 * 1024 * 1024;
/** pnpm writes `.modules.yaml` a few milliseconds before the current lockfile (measured: 7 ms); an install older by more than this is not trusted. */
const MODULES_OLDER_TOLERANCE_MS = 5000;
export const NPM_PNPM_ONLY_REASON = 'dependency changes are verified for npm and pnpm only';
export const TOO_MANY_REASON = 'too many packages to verify quickly';

export interface InstallVerification {
  verified: boolean;
  manager: PackageManager;
  /** Why it is not verified. */
  reason?: string;
  /** Package entries looked at. */
  entries: number;
  ms: number;
}

export interface VerifyInstallOptions {
  projectRoot: string;
  /** The new version's export: its lockfile and package.json are the ones `node_modules` must match. */
  newExportDir: string;
  manager: PackageManager;
  lockfile: string | null;
  /** Test hook: the clock (milliseconds). Default `performance.now`. */
  now?: () => number;
  maxEntries?: number;
  maxMs?: number;
}

/** The answer "no", with the reason. */
class Mismatch extends Error {}
const no = (reason: string): never => {
  throw new Mismatch(reason);
};

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

function readJson(path: string, what: string, missing?: string): Json {
  let text: string;
  try {
    if (statSync(path).size > MAX_LOCKFILE_BYTES) return no(TOO_MANY_REASON);
    text = readFileSync(path, 'utf8');
  } catch (error) {
    return no((error as NodeJS.ErrnoException).code === 'ENOENT' ? (missing ?? `${what} does not exist`) : `${what} could not be read: ${(error as Error).message}`);
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? parsed : no(`${what} is not a JSON object`);
  } catch {
    return no(`${what} is not valid JSON`);
  }
}

class Budget {
  entries = 0;
  readonly began: number;
  constructor(
    readonly now: () => number,
    readonly maxEntries: number,
    readonly maxMs: number,
  ) {
    this.began = now();
  }
  /** Counts package entries (lockfile entries, package folders looked at), then checks both limits. */
  count(n = 1): void {
    this.entries += n;
    if (this.entries > this.maxEntries) no(TOO_MANY_REASON);
    this.tick();
  }
  tick(): void {
    if (this.now() - this.began > this.maxMs) no(TOO_MANY_REASON);
  }
}

const depsOf = (pkg: Json, field: string): Record<string, string> => (isObject(pkg[field]) ? (pkg[field] as Record<string, string>) : {});

/** A nested `node_modules` must belong to a workspace the lockfile knows; otherwise this layout cannot be checked. */
function checkNestedDirs(projectRoot: string, known: (folder: string) => boolean): void {
  for (const rel of findNodeModulesDirs(projectRoot)) {
    if (rel !== 'node_modules' && !known(dirname(rel))) no(`${rel} is not covered by the lockfile, so this layout cannot be verified`);
  }
}

function versionOnDisk(folder: string): string | null {
  try {
    const pkg = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')) as Json;
    return typeof pkg.version === 'string' ? pkg.version : null;
  } catch {
    return null;
  }
}

function verifyNpm(projectRoot: string, exportDir: string, budget: Budget): void {
  const lock = readJson(join(exportDir, 'package-lock.json'), 'package-lock.json');
  if (lock.lockfileVersion !== 2 && lock.lockfileVersion !== 3) no(`package-lock.json has lockfileVersion ${String(lock.lockfileVersion)}; only 2 and 3 are verified`);
  const entries = isObject(lock.packages) ? lock.packages : no('package-lock.json has no "packages" map');
  const root = isObject(entries['']) ? entries[''] : no('package-lock.json has no root entry');
  budget.count(Object.keys(entries).length - 1); // before anything is looked at on disk: a huge lockfile is refused at once
  const pkg = readJson(join(exportDir, 'package.json'), 'package.json');
  for (const field of ['dependencies', 'devDependencies']) {
    const wanted = depsOf(pkg, field);
    const locked = depsOf(root, field);
    for (const name of new Set([...Object.keys(wanted), ...Object.keys(locked)])) {
      if (wanted[name] !== locked[name]) no(`package-lock.json does not describe package.json: ${name} is ${wanted[name] === undefined ? 'not in' : `"${wanted[name]}" in`} package.json and ${locked[name] === undefined ? 'not in' : `"${locked[name]}" in`} the lockfile`);
    }
  }

  const hiddenPath = join(projectRoot, 'node_modules', '.package-lock.json');
  const hidden = readJson(hiddenPath, 'node_modules/.package-lock.json', 'no node_modules/.package-lock.json: the install may not have finished');
  const installed = isObject(hidden.packages) ? hidden.packages : no('node_modules/.package-lock.json has no "packages" map');
  const hiddenMtime = statSync(hiddenPath).mtimeMs;

  for (const [path, raw] of Object.entries(entries)) {
    if (path === '') continue;
    budget.tick();
    const entry = isObject(raw) ? raw : no(`package-lock.json entry ${path} is not an object`);
    const inHidden = installed[path];
    const folder = join(projectRoot, path);
    const label = path.replace(/^(?:.*\/)?node_modules\//, '');
    if (entry.link === true) {
      if (!isObject(inHidden) || inHidden.link !== true || inHidden.resolved !== entry.resolved) no(`${label} is a workspace link that differs from the lockfile`);
      try {
        if (realpathSync(folder) !== realpathSync(join(projectRoot, String(entry.resolved)))) no(`${label} is linked to another folder than the lockfile says`);
      } catch (error) {
        if (error instanceof Mismatch) throw error;
        no(`${label} is not linked on disk`);
      }
      continue;
    }
    if (inHidden === undefined) {
      if (entry.optional === true && !existsSync(folder)) continue; // skipped for this platform
      no(`${label} is in the lockfile but not in node_modules/.package-lock.json`);
    }
    if (!isObject(inHidden)) return no(`node_modules/.package-lock.json entry ${path} is not an object`);
    if (typeof entry.version === 'string' && inHidden.version !== entry.version) no(`${label} is ${String(inHidden.version)} in node_modules/.package-lock.json, ${entry.version} in the lockfile`);
    for (const field of ['resolved', 'integrity']) {
      if (typeof entry[field] === 'string' && typeof inHidden[field] === 'string' && entry[field] !== inHidden[field]) no(`${label} has another ${field} in node_modules/.package-lock.json than in the lockfile`);
    }
    if (typeof entry.version === 'string') {
      const onDisk = versionOnDisk(folder);
      if (onDisk === null) no(`${label} is in the lockfile but its folder or package.json is missing from node_modules`);
      if (onDisk !== entry.version) no(`${label} is ${String(onDisk)} on disk, ${entry.version} in the lockfile`);
    }
  }
  for (const path of Object.keys(installed)) {
    budget.tick();
    if (!(path in entries)) no(`${path.replace(/^(?:.*\/)?node_modules\//, '')} is installed but not in the lockfile`);
  }

  // npm's own rule for trusting its hidden lockfile: nothing under node_modules is newer than it
  const modules = join(projectRoot, 'node_modules');
  const touched = (path: string, name: string): void => {
    budget.count();
    if (lstatSync(path).mtimeMs > hiddenMtime) no(`${name} was changed after the install finished (newer than node_modules/.package-lock.json)`);
  };
  for (const name of readdirSync(modules)) {
    if (name.startsWith('.')) continue;
    const path = join(modules, name);
    touched(path, name);
    if (name.startsWith('@') && statSync(path).isDirectory()) {
      for (const inner of readdirSync(path)) touched(join(path, inner), `${name}/${inner}`);
    }
  }
  checkNestedDirs(projectRoot, (folder) => isObject(entries[folder]));
}

function readLock(path: string, what: string, missing?: string): PnpmLock {
  try {
    if (statSync(path).size > MAX_LOCKFILE_BYTES) return no(TOO_MANY_REASON);
    return readPnpmLock(readFileSync(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return no(missing ?? `${what} does not exist`);
    throw error;
  }
}

function verifyPnpm(projectRoot: string, exportDir: string, budget: Budget): void {
  const project = readLock(join(exportDir, 'pnpm-lock.yaml'), 'pnpm-lock.yaml');
  const currentPath = join(projectRoot, 'node_modules', '.pnpm', 'lock.yaml');
  const current = readLock(currentPath, 'node_modules/.pnpm/lock.yaml', 'no node_modules/.pnpm/lock.yaml: the install may not have finished');
  budget.count(project.packages.size); // before anything is looked at on disk

  const modulesPath = join(projectRoot, 'node_modules', '.modules.yaml');
  const modules = readJson(modulesPath, 'node_modules/.modules.yaml', 'no node_modules/.modules.yaml: the install may not have finished');
  if (modules.pendingBuilds !== undefined && !(Array.isArray(modules.pendingBuilds) && modules.pendingBuilds.length === 0)) no('node_modules/.modules.yaml lists pending builds: the install did not finish');
  if (statSync(modulesPath).mtimeMs + MODULES_OLDER_TOLERANCE_MS < statSync(currentPath).mtimeMs) no('node_modules/.modules.yaml is older than node_modules/.pnpm/lock.yaml: the install may have been interrupted');

  const difference = comparePnpmLocks(project, current);
  if (difference !== null) no(difference);

  for (const [path, deps] of project.importers) {
    // the lockfile must describe this workspace's package.json (one-sided: pnpm may add auto-installed peers)
    let pkg: Json = {};
    try {
      pkg = readJson(join(exportDir, path, 'package.json'), `${path}/package.json`);
    } catch {
      if (path !== '.') pkg = {};
      else throw new Mismatch('package.json could not be read');
    }
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      for (const [name, range] of Object.entries(depsOf(pkg, section))) {
        if (deps.get(`${section}/${name}`)?.specifier !== range) no(`pnpm-lock.yaml does not describe ${path === '.' ? '' : `${path}/`}package.json: ${name} is "${range}" there`);
      }
    }
    for (const [key, dep] of deps) {
      budget.count(); // a direct dependency's folder
      const name = key.slice(key.indexOf('/') + 1);
      const link = join(projectRoot, path, 'node_modules', name);
      const where = `${path === '.' ? '' : `${path}: `}node_modules/${name}`;
      if (dep.version.startsWith('link:')) {
        if (!existsSync(link)) no(`${where} is missing`);
        continue;
      }
      let real: string;
      try {
        real = realpathSync(link);
      } catch {
        return no(`${where} is missing`);
      }
      const bare = dep.version.replace(/\(.*$/, '');
      const at = bare.lastIndexOf('@');
      const expected = at > 0 ? bare.slice(at + 1) : bare;
      const onDisk = versionOnDisk(real);
      if (onDisk === null) no(`${where} has no package.json`);
      if (/^\d+\.\d+\.\d+/.test(expected) && onDisk !== expected) no(`${where} is ${String(onDisk)} on disk, ${expected} in the lockfile`);
    }
  }
  checkNestedDirs(projectRoot, (folder) => project.importers.has(folder));
}

/** Verifies that the project's installed tree matches the new version's lockfile. Never throws; never writes. */
export function verifyInstall(options: VerifyInstallOptions): InstallVerification {
  const now = options.now ?? (() => performance.now());
  const budget = new Budget(now, options.maxEntries ?? MAX_ENTRIES, options.maxMs ?? MAX_MS);
  const result = (reason?: string): InstallVerification => ({
    verified: reason === undefined,
    manager: options.manager,
    ...(reason === undefined ? {} : { reason }),
    entries: budget.entries,
    ms: Math.round((now() - budget.began) * 10) / 10,
  });
  if (options.manager !== 'npm' && options.manager !== 'pnpm') return result(NPM_PNPM_ONLY_REASON);
  const present = LOCKFILES.filter((name) => existsSync(join(options.newExportDir, name)));
  if (options.lockfile === null || present.length === 0) return result('the new version has no package-lock.json or pnpm-lock.yaml, so node_modules cannot be compared with a lockfile');
  if (present.length > 1) return result(`the new version has more than one lockfile (${present.join(', ')})`);
  try {
    if (options.manager === 'npm') verifyNpm(options.projectRoot, options.newExportDir, budget);
    else verifyPnpm(options.projectRoot, options.newExportDir, budget);
    return result();
  } catch (error) {
    if (error instanceof Mismatch) return result(/^(?:too many|no node_modules)/.test(error.message) ? error.message : `node_modules does not match the new lockfile: ${error.message}`);
    if (error instanceof UnsupportedLockfile) return result(error.message);
    return result(`node_modules could not be verified: ${(error as Error).message}`);
  }
}
