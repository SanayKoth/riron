import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateRecipe } from '../run/recipe.js';
import { CaseValidationError, parseCaseId, validateCase } from './case.js';
import type { CorpusApp, CorpusFile, LoadedCase, LoadedCorpus } from './types.js';

export const CORPUS_FILE = 'corpus.json';
export const CASE_FILE = 'case.json';
export const PATCH_FILE = 'change.patch';
export const BASELINE_FOLDER = 'clean-baseline';

/** `<repo>/evals`, found from this file (`packages/engine/src/eval/`). */
export function defaultCorpusDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'evals');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new CaseValidationError(`${path}: ${(error as Error).message}`);
  }
}

/** Strict validation of corpus.json; recipes go through the engine's own recipe validator. */
export function validateCorpusFile(input: unknown): CorpusFile {
  if (!isPlainObject(input)) throw new CaseValidationError('corpus.json must be a JSON object');
  for (const key of Object.keys(input)) {
    if (key !== 'version' && key !== 'apps') throw new CaseValidationError(`corpus.json: unknown field "${key}"`);
  }
  if (typeof input.version !== 'string' || input.version === '') throw new CaseValidationError('corpus.json: version must be a non-empty string');
  if (!Array.isArray(input.apps) || input.apps.length === 0) throw new CaseValidationError('corpus.json: apps must be a non-empty array');
  const names = new Set<string>();
  const apps = input.apps.map((app: unknown, index): CorpusApp => {
    if (!isPlainObject(app)) throw new CaseValidationError(`corpus.json: apps[${index}] must be an object`);
    for (const key of Object.keys(app)) {
      if (key !== 'name' && key !== 'dir' && key !== 'recipe') throw new CaseValidationError(`corpus.json: apps[${index}]: unknown field "${key}"`);
    }
    const { name, dir } = app;
    if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(name)) {
      throw new CaseValidationError(`corpus.json: apps[${index}].name must be a lowercase name`);
    }
    if (names.has(name)) throw new CaseValidationError(`corpus.json: duplicate app "${name}"`);
    names.add(name);
    if (typeof dir !== 'string' || dir === '' || isAbsolute(dir) || normalize(dir).startsWith('..')) {
      throw new CaseValidationError(`corpus.json: apps[${index}].dir must be a relative folder inside the corpus`);
    }
    let recipe;
    try {
      recipe = validateRecipe(app.recipe);
    } catch (error) {
      throw new CaseValidationError(`corpus.json: apps[${index}] (${name}): ${(error as Error).message}`);
    }
    return { name, dir, recipe };
  });
  return { version: input.version, apps };
}

/**
 * Reads and validates `corpus.json` and every `cases/<app>/<folder>/case.json` under `rootDir`.
 * Checks that ids match folder names and are unique, that every app has a folder, and that
 * `change.patch` exists exactly when the case is not the baseline.
 */
export function loadCorpus(rootDir: string = defaultCorpusDir()): LoadedCorpus {
  const root = resolve(rootDir);
  const file = validateCorpusFile(readJson(join(root, CORPUS_FILE)));
  const cases: LoadedCase[] = [];
  const seen = new Set<string>();
  for (const app of file.apps) {
    const appDir = join(root, app.dir);
    if (!existsSync(join(appDir, 'package.json')) || !existsSync(join(appDir, 'package-lock.json'))) {
      throw new CaseValidationError(`${app.name}: ${app.dir} needs a package.json and a package-lock.json`);
    }
    const casesDir = join(root, 'cases', app.name);
    if (!existsSync(casesDir)) throw new CaseValidationError(`${app.name}: no cases folder at ${casesDir}`);
    for (const folder of readdirSync(casesDir).sort()) {
      const dir = join(casesDir, folder);
      if (!statSync(dir).isDirectory()) continue;
      const parsed = validateCase(readJson(join(dir, CASE_FILE)));
      if (parsed.id !== `${app.name}/${folder}`) {
        throw new CaseValidationError(`${dir}: id "${parsed.id}" does not match the folder (expected "${app.name}/${folder}")`);
      }
      if (parseCaseId(parsed.id) === null || seen.has(parsed.id)) throw new CaseValidationError(`duplicate or malformed case id "${parsed.id}"`);
      seen.add(parsed.id);
      const patchPath = join(dir, PATCH_FILE);
      const hasPatch = existsSync(patchPath);
      if (folder === BASELINE_FOLDER && hasPatch) throw new CaseValidationError(`${parsed.id}: the baseline must not have a ${PATCH_FILE}`);
      if (folder !== BASELINE_FOLDER && !hasPatch) throw new CaseValidationError(`${parsed.id}: missing ${PATCH_FILE}`);
      cases.push({ ...parsed, dir, patchPath: hasPatch ? patchPath : null });
    }
  }
  return { ...file, rootDir: root, cases };
}

/** The files a `git diff` patch touches (both sides of each `diff --git a/x b/y` line). */
export function patchPaths(patchText: string): string[] {
  const paths = new Set<string>();
  for (const match of patchText.matchAll(/^diff --git a\/(.+) b\/(.+)$/gm)) {
    paths.add(match[1] as string);
    paths.add(match[2] as string);
  }
  return [...paths].sort();
}

/** True when `path` is a plain relative path that stays inside the app folder. */
export function isInsideApp(path: string): boolean {
  const normalized = normalize(path);
  return !isAbsolute(path) && normalized !== '..' && !normalized.startsWith(`..${sep}`) && !path.includes('\0');
}
