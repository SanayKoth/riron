import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const TOKEN_FILE = 'token';
export const ENGINE_FILE = 'engine.json';
export const HOOK_ERRORS_FILE = 'hook-errors.log';
export const SNAPSHOTS_DIR = 'snapshots';
export const HANDOFF_DIR = 'handoff';

const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

export interface EngineInfo {
  port: number;
  pid: number;
  /** ISO 8601 time the server started listening. */
  startedAt: string;
}

/** `RIRON_HOME` if set (and non-empty), else `~/.riron`. */
export function resolveHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.RIRON_HOME;
  return fromEnv !== undefined && fromEnv !== '' ? fromEnv : join(homedir(), '.riron');
}

/** Creates the Riron home (mode 0700) if it is missing and returns its path. */
export function ensureHome(home: string = resolveHomeDir()): string {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  return home;
}

/**
 * Returns the local auth token, creating it on first use. The token is 64 lowercase hex
 * characters. An existing file is never overwritten: a malformed one is an error.
 */
export function ensureToken(home: string = resolveHomeDir()): string {
  ensureHome(home);
  const file = join(home, TOKEN_FILE);
  try {
    writeFileSync(file, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const token = readFileSync(file, 'utf8').trim();
  if (!TOKEN_PATTERN.test(token)) {
    throw new Error(
      `Riron token file ${file} is malformed (expected 64 lowercase hex characters). ` +
        'It was left untouched; delete it to have a new one generated.',
    );
  }
  if ((statSync(file).mode & 0o777) !== 0o600) chmodSync(file, 0o600);
  return token;
}

/** Writes engine.json atomically (temp file in the same folder, then rename), mode 0600. */
export function writeEngineInfo(home: string, info: EngineInfo): void {
  const file = join(home, ENGINE_FILE);
  const temp = join(home, `.${ENGINE_FILE}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    writeFileSync(temp, `${JSON.stringify(info)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

export function readEngineInfo(home: string): EngineInfo | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(home, ENGINE_FILE), 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) return null;
    const { port, pid, startedAt } = parsed as Record<string, unknown>;
    if (typeof port !== 'number' || typeof pid !== 'number' || typeof startedAt !== 'string') {
      return null;
    }
    return { port, pid, startedAt };
  } catch {
    return null;
  }
}

/** Removes engine.json, but only if it still names `pid` (another engine may have replaced it). */
export function removeEngineInfo(home: string, pid: number = process.pid): boolean {
  const info = readEngineInfo(home);
  if (info === null || info.pid !== pid) return false;
  rmSync(join(home, ENGINE_FILE), { force: true });
  return true;
}
