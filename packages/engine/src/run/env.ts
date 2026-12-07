import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FAKE_ENV_FILES } from '../snapshot/secrets.js';
import { resolveRecipe } from './recipe.js';
import type { Recipe } from './recipe.js';

/** Keys Riron sets itself; a fake from .env.example must not replace them. */
const PROTECTED_KEYS = new Set([
  'PATH',
  'HOME',
  'TMPDIR',
  'LANG',
  'TZ',
  'CI',
  'BROWSER',
  'FORCE_COLOR',
  'NO_UPDATE_NOTIFIER',
  'NEXT_TELEMETRY_DISABLED',
  'HOST',
  'NODE_OPTIONS',
  'NODE_ENV',
  'NO_COLOR',
]);
const KEY_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;

/** Keys named by simple `KEY=...` lines of the .env.example/.sample/.template files. */
export function readEnvExampleKeys(appRoot: string): string[] {
  const keys = new Set<string>();
  for (const name of FAKE_ENV_FILES) {
    const file = join(appRoot, name);
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (line.trimStart().startsWith('#')) continue;
      const match = KEY_LINE.exec(line);
      if (match?.[1] !== undefined) keys.add(match[1]);
    }
  }
  return [...keys];
}

export interface BuildRunEnvOptions {
  /** The caller's environment. Only PATH is taken from it. */
  base: NodeJS.ProcessEnv;
  runDir: string;
  port: number;
  recipe: Recipe;
  appRoot: string;
}

interface CoreEnvOptions {
  base: NodeJS.ProcessEnv;
  runDir: string;
  appRoot: string;
  memoryLimitMb: number;
  /** Keys that a fake from .env.example must not set (besides the protected ones). */
  reservedKeys: readonly string[];
  /** Applied after the fakes. */
  env: Record<string, string>;
  extra?: Record<string, string>;
}

/** The allowlisted environment shared by apps and one-shot commands. HOME and TMPDIR are created. */
function buildCoreEnv(options: CoreEnvOptions): Record<string, string> {
  const { base, runDir, appRoot } = options;
  const home = join(runDir, 'home');
  const tmp = join(runDir, 'tmp');
  mkdirSync(home, { recursive: true });
  mkdirSync(tmp, { recursive: true });

  const env: Record<string, string> = {};
  if (base.PATH !== undefined) env.PATH = base.PATH;
  Object.assign(env, {
    HOME: home,
    TMPDIR: tmp,
    LANG: 'en_US.UTF-8',
    TZ: 'UTC',
    CI: '1',
    BROWSER: 'none',
    FORCE_COLOR: '0',
    NO_UPDATE_NOTIFIER: '1',
    NEXT_TELEMETRY_DISABLED: '1',
    HOST: '127.0.0.1',
    NODE_OPTIONS: `--max-old-space-size=${options.memoryLimitMb}`,
    ...options.extra,
  });
  for (const key of readEnvExampleKeys(appRoot)) {
    if (PROTECTED_KEYS.has(key) || options.reservedKeys.includes(key)) continue;
    env[key] = `riron-fake-${key.toLowerCase()}`;
  }
  Object.assign(env, options.env);
  return env;
}

/**
 * Builds the environment of the app from scratch: nothing from `base` except PATH. HOME and
 * TMPDIR point into the run folder (created here), and secrets are replaced by fakes.
 */
export function buildRunEnv(options: BuildRunEnvOptions): Record<string, string> {
  const { base, runDir, port, appRoot } = options;
  const recipe = resolveRecipe(options.recipe);
  const env = buildCoreEnv({
    base,
    runDir,
    appRoot,
    memoryLimitMb: recipe.memoryLimitMb,
    reservedKeys: [recipe.portEnv],
    env: recipe.env,
  });
  env[recipe.portEnv] = String(port);
  return env;
}

export interface BuildCommandEnvOptions {
  base: NodeJS.ProcessEnv;
  runDir: string;
  appRoot: string;
  memoryLimitMb: number;
  /** Extra values, applied last (for example the arguments a check needs). */
  env?: Record<string, string>;
}

/**
 * The environment of a one-shot command (a fast check): the same allowlist as the app's, with
 * `CI=1`, `NO_COLOR=1` and `FORCE_COLOR=0`, and no port. `.env` files are never read.
 */
export function buildCommandEnv(options: BuildCommandEnvOptions): Record<string, string> {
  return buildCoreEnv({
    base: options.base,
    runDir: options.runDir,
    appRoot: options.appRoot,
    memoryLimitMb: options.memoryLimitMb,
    reservedKeys: [],
    env: options.env ?? {},
    extra: { NO_COLOR: '1' },
  });
}
