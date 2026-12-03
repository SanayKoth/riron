import { execFile } from 'node:child_process';
import { GitCommandError } from '../errors.js';

export const DEFAULT_GIT_TIMEOUT_MS = 5 * 60_000;
const MAX_BUFFER_BYTES = 256 * 1024 * 1024;

/**
 * Config forced on every call so a user's git config cannot make Riron write into
 * their .git folder or behave differently from run to run:
 * - fsmonitor: never start or talk to a filesystem-monitor daemon in the user's repo.
 * - splitIndex: split indexes write a shared index file into the .git folder.
 * - sparseCheckout / index.sparse: a temp index must hold every path of the tree.
 * - gc.auto / maintenance.auto: never let a command kick off housekeeping.
 */
const HARDENING_CONFIG = [
  'core.fsmonitor=false',
  'core.splitIndex=false',
  'core.sparseCheckout=false',
  'index.sparse=false',
  'gc.auto=0',
  'maintenance.auto=false',
] as const;

/** Variables that would silently redirect git away from the cwd we pass. */
const INHERITED_GIT_VARS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_PREFIX',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
] as const;

export interface RunGitOptions {
  /** Explicit working directory. Required: there is no implicit cwd. */
  cwd: string;
  /** Sets GIT_INDEX_FILE for this call. Leave unset to not touch any index. */
  indexFile?: string;
  /**
   * Sets GIT_OBJECT_DIRECTORY for this call: Riron's per-project object store. Git reads and
   * writes objects here and nowhere else, so it never meets (and never freshens) an object of
   * the user's repository. GIT_ALTERNATE_OBJECT_DIRECTORIES is never set.
   */
  objectDir?: string;
  /** Written to the command's standard input (for `--stdin` options). */
  input?: string;
  timeoutMs?: number;
  /** Exit codes that are returned instead of thrown (e.g. 1 for `rev-parse --verify`). */
  okExitCodes?: readonly number[];
}

export interface GitResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** Builds the environment for a git child process. Exported for tests. */
export function buildGitEnv(
  indexFile?: string,
  base: NodeJS.ProcessEnv = process.env,
  objects: { objectDir?: string } = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const name of INHERITED_GIT_VARS) delete env[name];
  env.GIT_OPTIONAL_LOCKS = '0'; // read-only commands must not refresh/lock the real index
  env.GIT_TERMINAL_PROMPT = '0';
  // Untranslated messages, so callers can recognise specific errors. GNU gettext honours
  // LANGUAGE over LC_ALL in some setups, so it must not be inherited.
  env.LC_ALL = 'C';
  env.LANG = 'C';
  delete env.LANGUAGE;
  if (indexFile !== undefined) env.GIT_INDEX_FILE = indexFile;
  if (objects.objectDir !== undefined) env.GIT_OBJECT_DIRECTORY = objects.objectDir;
  return env;
}

/** Runs `git <args>` with execFile (no shell). Rejects with GitCommandError on failure. */
export function runGit(args: readonly string[], options: RunGitOptions): Promise<GitResult> {
  const okExitCodes = options.okExitCodes ?? [];
  const fullArgs = [...HARDENING_CONFIG.flatMap((kv) => ['-c', kv]), ...args];
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      fullArgs,
      {
        cwd: options.cwd,
        env: buildGitEnv(options.indexFile, process.env, options),
        timeout: options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER_BYTES,
        encoding: 'utf8',
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout, stderr, exitCode: 0 });
          return;
        }
        const exitCode = typeof error.code === 'number' ? error.code : null;
        if (exitCode !== null && okExitCodes.includes(exitCode)) {
          resolve({ stdout, stderr, exitCode });
          return;
        }
        const timedOut = error.killed === true && error.signal === 'SIGTERM';
        reject(new GitCommandError(args, exitCode, stderr || error.message, timedOut, error));
      },
    );
    if (options.input !== undefined) {
      // A git that exits early closes the pipe; the exit code reports the real failure.
      child.stdin?.on('error', () => {});
      child.stdin?.end(options.input);
    }
  });
}
