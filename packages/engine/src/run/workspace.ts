import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { INCOMPLETE_MARKER } from '../snapshot/types.js';

export const RUNS_DIR = 'runs';
export const LOCKFILES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'] as const;

/** Thrown (and turned into a `deps-missing` result by startApp) when the project has no node_modules. */
export class DepsMissingError extends Error {
  override readonly name = 'DepsMissingError';
  constructor(
    readonly projectRoot: string,
    readonly runId: string,
  ) {
    super(
      `deps-missing: ${join(projectRoot, 'node_modules')} does not exist. ` +
        'Riron does not install dependencies; install them in the project first.',
    );
  }
}

export interface RunWorkspace {
  runId: string;
  /** `<home>/runs/<runId>` */
  runDir: string;
  /** `<runDir>/app`: the throwaway copy the app runs in. */
  appRoot: string;
  warnings: string[];
}

function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** realpath of the deepest existing ancestor plus the missing remainder. */
function realpathLoose(path: string): string {
  const missing: string[] = [];
  let current = resolve(path);
  for (;;) {
    try {
      return join(realpathSync(current), ...missing.reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
      const parent = dirname(current);
      if (parent === current) return current;
      missing.push(basename(current));
      current = parent;
    }
  }
}

/** macOS: an APFS copy-on-write clone. (Other platforms would add their own function.) */
export function cloneTree(source: string, destination: string): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    execFile('/bin/cp', ['-c', '-R', source, destination], (error, _stdout, stderr) => {
      if (error) {
        reject(new Error(`could not clone ${source} to ${destination}: ${stderr.trim() || error.message}`));
      } else {
        resolvePromise();
      }
    });
  });
}

/**
 * Every `node_modules` directory under `projectRoot` (relative paths), not looking inside
 * other node_modules or .git. Symlinks are not followed.
 */
export function findNodeModulesDirs(projectRoot: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue; // symlinks and files are skipped
      if (entry.name === '.git') continue;
      const rel = prefix === '' ? entry.name : join(prefix, entry.name);
      if (entry.name === 'node_modules') found.push(rel);
      else walk(join(dir, entry.name), rel);
    }
  };
  walk(projectRoot, '');
  return found.sort();
}

function readIfExists(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
}

function depsOf(packageJson: Buffer | null): string {
  if (packageJson === null) return 'none';
  try {
    const pkg = JSON.parse(packageJson.toString('utf8')) as Record<string, unknown>;
    const sorted = (value: unknown): unknown =>
      typeof value === 'object' && value !== null
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
        : null;
    return JSON.stringify([sorted(pkg.dependencies), sorted(pkg.devDependencies)]);
  } catch {
    return 'unparseable';
  }
}

/** Warnings for lockfile or package.json dependency differences between export and project. */
export function compareDependencies(exportDir: string, projectRoot: string): string[] {
  const warnings: string[] = [];
  for (const name of LOCKFILES) {
    const inExport = readIfExists(join(exportDir, name));
    const inProject = readIfExists(join(projectRoot, name));
    if (inExport === null && inProject === null) continue;
    if (inExport === null || inProject === null || !inExport.equals(inProject)) {
      warnings.push(`deps-mismatch: ${name} differs between the export and the project`);
    }
  }
  const exportPkg = readIfExists(join(exportDir, 'package.json'));
  const projectPkg = readIfExists(join(projectRoot, 'package.json'));
  if (depsOf(exportPkg) !== depsOf(projectPkg)) {
    warnings.push('deps-mismatch: package.json dependencies/devDependencies differ between the export and the project');
  }
  return warnings;
}

export function newRunId(now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `${stamp}-${randomBytes(4).toString('hex')}`;
}

export interface PrepareRunWorkspaceOptions {
  home: string;
  exportDir: string;
  projectRoot: string;
}

/**
 * Creates `<home>/runs/<runId>/`, clones the export to `app/` and the project's node_modules
 * folders into it. Reads from `projectRoot`; never writes there.
 */
export async function prepareRunWorkspace(options: PrepareRunWorkspaceOptions): Promise<RunWorkspace> {
  const home = resolve(options.home);
  const exportDir = resolve(options.exportDir);
  const projectRoot = resolve(options.projectRoot);
  const runId = newRunId();
  const runDir = join(home, RUNS_DIR, runId);
  const appRoot = join(runDir, 'app');

  const realProject = realpathSync(projectRoot);
  if (isInside(realpathLoose(exportDir), realProject)) {
    throw new Error(`refusing to use an export inside the project: ${exportDir}`);
  }
  if (isInside(realpathLoose(runDir), realProject)) {
    throw new Error(`refusing to create a run folder inside the project: ${runDir}`);
  }
  if (!existsSync(exportDir) || !lstatSync(exportDir).isDirectory()) {
    throw new Error(`export folder does not exist: ${exportDir}`);
  }
  if (existsSync(join(exportDir, INCOMPLETE_MARKER))) {
    throw new Error(`export is incomplete (${INCOMPLETE_MARKER} present): ${exportDir}`);
  }

  const nodeModulesDirs = findNodeModulesDirs(projectRoot);
  if (!nodeModulesDirs.includes('node_modules')) throw new DepsMissingError(projectRoot, runId);

  await mkdir(runDir, { recursive: true, mode: 0o700 });
  try {
    await cloneTree(exportDir, appRoot);
    for (const rel of nodeModulesDirs) {
      const target = join(appRoot, rel);
      await rm(target, { recursive: true, force: true }); // a committed node_modules would nest the clone
      await mkdir(dirname(target), { recursive: true });
      await cloneTree(join(projectRoot, rel), target);
    }
  } catch (error) {
    await rm(runDir, { recursive: true, force: true });
    throw error;
  }

  return { runId, runDir, appRoot, warnings: compareDependencies(exportDir, projectRoot) };
}

/** Deletes a run folder. Refuses anything that is not directly under `<home>/runs/`. */
export async function removeRunWorkspace(home: string, runDir: string): Promise<void> {
  const runsRoot = join(resolve(home), RUNS_DIR);
  const target = resolve(runDir);
  if (dirname(target) !== runsRoot) {
    throw new Error(`refusing to remove ${target}: not a folder directly under ${runsRoot}`);
  }
  await rm(target, { recursive: true, force: true });
}
