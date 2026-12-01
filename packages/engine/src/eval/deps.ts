import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { copyFile, mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

export const EVALS_DIR = 'evals';
export const DEPS_DIR = 'deps';
const NPM_TIMEOUT_MS = 5 * 60_000;

/** Thrown when the dependency cache for an app is missing and `npm ci` could not build it. */
export class DepsInstallError extends Error {
  override readonly name = 'DepsInstallError';
}

export function lockfileHash(lockfile: Buffer | string): string {
  return createHash('sha256').update(lockfile).digest('hex').slice(0, 12);
}

export interface EnsureDepsOptions {
  app: string;
  /** The base app folder (holds package.json and package-lock.json). */
  appDir: string;
  /** RIRON_HOME. The cache lives in `<home>/evals/deps/`. */
  home: string;
}

export interface EnsuredDeps {
  /** The cached `node_modules` folder to clone into each case copy. */
  nodeModules: string;
  /** True when it already existed. */
  cached: boolean;
}

function runNpm(args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('npm', args, { cwd, env: process.env, timeout: NPM_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${(stderr || stdout || error.message).trim().split('\n').slice(-8).join('\n')}`));
      else resolve();
    });
  });
}

/**
 * Once per app per lockfile: `npm ci --ignore-scripts` into
 * `<home>/evals/deps/<app>-<first 12 hex of sha256 of the lockfile>/node_modules`, reused while
 * the lockfile is unchanged. It is built in a temporary sibling folder and renamed into place, so
 * a half-installed cache never exists. Install scripts never run.
 */
export async function ensureDeps(options: EnsureDepsOptions): Promise<EnsuredDeps> {
  const lockfile = readFileSync(join(options.appDir, 'package-lock.json'));
  const finalDir = join(options.home, EVALS_DIR, DEPS_DIR, `${options.app}-${lockfileHash(lockfile)}`);
  const nodeModules = join(finalDir, 'node_modules');
  if (existsSync(nodeModules)) return { nodeModules, cached: true };

  const tempDir = `${finalDir}.tmp-${randomBytes(4).toString('hex')}`;
  await mkdir(tempDir, { recursive: true });
  try {
    await copyFile(join(options.appDir, 'package.json'), join(tempDir, 'package.json'));
    await copyFile(join(options.appDir, 'package-lock.json'), join(tempDir, 'package-lock.json'));
    try {
      await runNpm(['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], tempDir);
    } catch (error) {
      throw new DepsInstallError(
        `Could not install the dependencies of the corpus app "${options.app}" and there is no cached copy. ` +
          `The first run needs the network (npm ci --ignore-scripts).\n${(error as Error).message}`,
      );
    }
    await mkdir(join(tempDir, 'node_modules'), { recursive: true }); // an app with no dependencies still needs the folder
    await rm(finalDir, { recursive: true, force: true });
    await rename(tempDir, finalDir);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
  return { nodeModules, cached: false };
}
