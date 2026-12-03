import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DEPS_DIR, EVALS_DIR, lockfileHash } from './deps.js';
import type { LoadedCorpus } from './types.js';

/** Retention for `<home>/evals/`: result folders, the pin list and the dependency cache. */
export const KEEP_EVAL_RESULTS = 20;
export const PINNED_FILE = 'pinned.txt';

/** A result folder is named `YYYYMMDDTHHMMSSZ-<hex>` (see `inspectionName`). */
const RESULT_NAME = /^\d{8}T\d{6}Z-[0-9a-f]+$/;
/** A dependency cache folder is `<app>-<12 hex of the lockfile hash>`; `<...>.tmp-*` is one being built. */
const DEPS_NAME = /^[a-z0-9][a-z0-9-]*-[0-9a-f]{12}$/;

export const isResultFolderName = (name: string): boolean => RESULT_NAME.test(name);

const pinnedPath = (home: string): string => join(resolve(home), EVALS_DIR, PINNED_FILE);

/** Names in `pinned.txt`: one per line; blank lines are skipped and `#` starts a comment. */
export function parsePinned(text: string): string[] {
  const names: string[] = [];
  for (const line of text.split('\n')) {
    const name = line.replace(/#.*$/, '').trim();
    if (name !== '') names.push(name);
  }
  return names;
}

export async function readPinned(home: string): Promise<string[]> {
  try {
    return parsePinned(await readFile(pinnedPath(home), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export interface EvalRetentionResult {
  /** Names of the result folders that were deleted. */
  removedResults: string[];
  /** Names of the dependency cache folders that were deleted. */
  removedDeps: string[];
}

export interface EvalRetentionOptions {
  home: string;
  corpus: LoadedCorpus;
  /** Newest result folders to keep (pinned ones are kept on top of these). Default 20. */
  keep?: number;
}

/**
 * Keeps the newest `keep` result folders under `<home>/evals/` (by name, which starts with the
 * UTC time) plus every folder named in `pinned.txt`, and deletes the older ones. In `deps/` it
 * keeps only `<app>-<hash>` for each corpus app's current lockfile and deletes the other
 * `<app>-<hash>` folders; `.tmp-*` folders (being built) and anything else are left alone.
 * The dependency cache is not touched if a lockfile cannot be read.
 */
export async function applyEvalRetention(options: EvalRetentionOptions): Promise<EvalRetentionResult> {
  const evalsDir = join(resolve(options.home), EVALS_DIR);
  const result: EvalRetentionResult = { removedResults: [], removedDeps: [] };
  let entries;
  try {
    entries = await readdir(evalsDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return result;
    throw error;
  }

  const pinned = new Set(await readPinned(options.home));
  const folders = entries
    .filter((entry) => entry.isDirectory() && isResultFolderName(entry.name))
    .map((entry) => entry.name)
    .sort()
    .reverse(); // newest first
  for (const name of folders.slice(options.keep ?? KEEP_EVAL_RESULTS)) {
    if (pinned.has(name)) continue;
    await rm(join(evalsDir, name), { recursive: true, force: true });
    result.removedResults.push(name);
  }

  const depsDir = join(evalsDir, DEPS_DIR);
  let current: Set<string> | undefined;
  try {
    current = new Set(
      options.corpus.apps.map((app) => `${app.name}-${lockfileHash(readFileSync(join(options.corpus.rootDir, app.dir, 'package-lock.json')))}`),
    );
  } catch {
    current = undefined; // cannot tell what is current: delete nothing
  }
  if (current !== undefined && existsSync(depsDir)) {
    for (const entry of await readdir(depsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !DEPS_NAME.test(entry.name) || current.has(entry.name)) continue;
      await rm(join(depsDir, entry.name), { recursive: true, force: true });
      result.removedDeps.push(entry.name);
    }
  }
  result.removedResults.sort();
  result.removedDeps.sort();
  return result;
}

/** One line for the eval CLI. */
export function describeEvalRetention(result: EvalRetentionResult): string {
  const parts = [
    `${result.removedResults.length} old result folder${result.removedResults.length === 1 ? '' : 's'}`,
    `${result.removedDeps.length} old dependency cache${result.removedDeps.length === 1 ? '' : 's'}`,
  ];
  return result.removedResults.length + result.removedDeps.length === 0 ? 'retention: nothing to remove' : `retention: removed ${parts.join(' and ')}`;
}

export class PinError extends Error {
  override readonly name = 'PinError';
}

/** Writes `text` to `file` atomically (temp file, then rename). */
async function writeAtomic(file: string, text: string): Promise<void> {
  const temp = `${file}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(temp, text);
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

/**
 * Adds `name` to `<home>/evals/pinned.txt` (after checking that the result folder exists), or with
 * `remove` takes it out. Comments and other lines are kept as they are. Returns whether the file
 * changed.
 */
export async function setPinned(home: string, name: string, options: { remove?: boolean } = {}): Promise<boolean> {
  if (!isResultFolderName(name)) throw new PinError(`"${name}" is not an eval result folder name (YYYYMMDDTHHMMSSZ-<hex>)`);
  const file = pinnedPath(home);
  let text = '';
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const lines = text === '' ? [] : text.replace(/\n$/, '').split('\n');
  const isPinLine = (line: string): boolean => line.replace(/#.*$/, '').trim() === name;

  if (options.remove === true) {
    if (!lines.some(isPinLine)) return false;
    const kept = lines.filter((line) => !isPinLine(line));
    await writeAtomic(file, kept.length === 0 ? '' : `${kept.join('\n')}\n`);
    return true;
  }
  const folder = await stat(join(resolve(home), EVALS_DIR, name)).catch(() => null);
  if (folder === null || !folder.isDirectory()) throw new PinError(`no result folder ${name} in ${join(resolve(home), EVALS_DIR)}`);
  if (lines.some(isPinLine)) return false;
  await writeAtomic(file, `${[...lines, name].join('\n')}\n`);
  return true;
}
