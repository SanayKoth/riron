import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, normalize, sep } from 'node:path';

/** How Riron starts an app and decides it is ready. Plain JSON data. */
export type Recipe = {
  /** argv, e.g. ["npm", "run", "dev"]. command[0] is resolved via the stripped PATH. */
  command: string[];
  /** Relative to the app root. Default ".". Must stay inside it. */
  cwd?: string;
  /** Extra environment values, applied after the fake values. */
  env?: Record<string, string>;
  /** Env var that receives the port. Default "PORT". */
  portEnv?: string;
  ready: { kind: 'http'; path?: string } | { kind: 'log'; pattern: string };
  /** Default 60000. */
  startTimeoutMs?: number;
  /** Default 600000. The run is killed after this no matter what. */
  maxRunMs?: number;
  /** Default 2048. Limit on the RSS of the whole process tree. */
  memoryLimitMb?: number;
  /** Time limits of the fast checks (Task 7), in milliseconds. Each is at most `MAX_CHECK_TIMEOUT_MS`. */
  checks?: CheckTimeouts;
};

export const CHECK_TIMEOUT_NAMES = ['build', 'typecheck', 'lint', 'test'] as const;
export type CheckTimeoutName = (typeof CHECK_TIMEOUT_NAMES)[number];
export type CheckTimeouts = { [K in CheckTimeoutName]?: number };
/** The longest time limit a recipe may set for one fast check: 30 minutes. */
export const MAX_CHECK_TIMEOUT_MS = 30 * 60_000;
/** Defaults: 5 minutes for build, typecheck and lint; 10 minutes for test. */
export const DEFAULT_CHECK_TIMEOUTS_MS: Readonly<Record<CheckTimeoutName, number>> = {
  build: 5 * 60_000,
  typecheck: 5 * 60_000,
  lint: 5 * 60_000,
  test: 10 * 60_000,
};

export const DEFAULT_START_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_RUN_MS = 600_000;
export const DEFAULT_MEMORY_LIMIT_MB = 2048;
export const DEFAULT_PORT_ENV = 'PORT';

/** A recipe with every default filled in. */
export type ResolvedRecipe = Recipe & {
  cwd: string;
  env: Record<string, string>;
  portEnv: string;
  startTimeoutMs: number;
  maxRunMs: number;
  memoryLimitMb: number;
};

export function resolveRecipe(recipe: Recipe): ResolvedRecipe {
  return {
    ...recipe,
    cwd: recipe.cwd ?? '.',
    env: recipe.env ?? {},
    portEnv: recipe.portEnv ?? DEFAULT_PORT_ENV,
    startTimeoutMs: recipe.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS,
    maxRunMs: recipe.maxRunMs ?? DEFAULT_MAX_RUN_MS,
    memoryLimitMb: recipe.memoryLimitMb ?? DEFAULT_MEMORY_LIMIT_MB,
  };
}

const RECIPE_KEYS = new Set([
  'command',
  'cwd',
  'env',
  'portEnv',
  'ready',
  'startTimeoutMs',
  'maxRunMs',
  'memoryLimitMb',
  'checks',
]);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(message: string): never {
  throw new Error(`Invalid recipe: ${message}`);
}

function positiveNumber(value: unknown, name: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    fail(`${name} must be a positive number (got ${JSON.stringify(value)})`);
  }
}

/** Returns the value typed as a Recipe, or throws an Error with a clear message. */
export function validateRecipe(input: unknown): Recipe {
  if (!isPlainObject(input)) fail('expected a JSON object');
  for (const key of Object.keys(input)) {
    if (!RECIPE_KEYS.has(key)) fail(`unknown field "${key}"`);
  }

  const { command, cwd, env, portEnv, ready } = input;
  if (!Array.isArray(command) || command.length === 0) fail('command must be a non-empty array of strings');
  command.forEach((arg, index) => {
    if (typeof arg !== 'string') fail(`command[${index}] must be a string`);
  });
  if (command[0] === '') fail('command[0] must not be empty');

  if (cwd !== undefined) {
    if (typeof cwd !== 'string' || cwd === '') fail('cwd must be a non-empty string');
    const normalized = normalize(cwd);
    if (isAbsolute(cwd) || normalized === '..' || normalized.startsWith(`..${sep}`)) {
      fail(`cwd must stay inside the app root (got "${cwd}")`);
    }
  }

  if (env !== undefined) {
    if (!isPlainObject(env)) fail('env must be an object of strings');
    for (const [key, value] of Object.entries(env)) {
      if (typeof value !== 'string') fail(`env.${key} must be a string`);
    }
  }

  if (portEnv !== undefined && (typeof portEnv !== 'string' || !ENV_NAME.test(portEnv))) {
    fail('portEnv must be an environment variable name');
  }

  if (!isPlainObject(ready)) fail('ready must be an object');
  if (ready.kind === 'http') {
    if (ready.path !== undefined && (typeof ready.path !== 'string' || !ready.path.startsWith('/'))) {
      fail('ready.path must be a string starting with "/"');
    }
    for (const key of Object.keys(ready)) {
      if (key !== 'kind' && key !== 'path') fail(`unknown field "ready.${key}"`);
    }
  } else if (ready.kind === 'log') {
    if (typeof ready.pattern !== 'string' || ready.pattern === '') {
      fail('ready.pattern must be a non-empty string');
    }
    try {
      new RegExp(ready.pattern);
    } catch (error) {
      fail(`ready.pattern is not a valid regular expression: ${(error as Error).message}`);
    }
    for (const key of Object.keys(ready)) {
      if (key !== 'kind' && key !== 'pattern') fail(`unknown field "ready.${key}"`);
    }
  } else {
    fail(`ready.kind must be "http" or "log" (got ${JSON.stringify(ready.kind)})`);
  }

  for (const name of ['startTimeoutMs', 'maxRunMs', 'memoryLimitMb'] as const) {
    if (input[name] !== undefined) positiveNumber(input[name], name);
  }

  if (input.checks !== undefined) {
    if (!isPlainObject(input.checks)) fail('checks must be an object');
    for (const [name, value] of Object.entries(input.checks)) {
      if (!(CHECK_TIMEOUT_NAMES as readonly string[]).includes(name)) {
        fail(`unknown field "checks.${name}" (allowed: ${CHECK_TIMEOUT_NAMES.join(', ')})`);
      }
      positiveNumber(value, `checks.${name}`);
      if ((value as number) > MAX_CHECK_TIMEOUT_MS) {
        fail(`checks.${name} must be at most ${MAX_CHECK_TIMEOUT_MS} ms (30 minutes) (got ${value as number})`);
      }
    }
  }

  return input as unknown as Recipe;
}

export type PackageManager = 'pnpm' | 'yarn' | 'bun' | 'npm';

const LOCKFILES: ReadonlyArray<readonly [string, PackageManager]> = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
];

/** The package manager named by the project's lockfile (npm when there is none). */
export function detectPackageManager(projectDir: string): { manager: PackageManager; lockfile: string | null } {
  const found = LOCKFILES.find(([file]) => existsSync(join(projectDir, file)));
  return found === undefined ? { manager: 'npm', lockfile: null } : { manager: found[1], lockfile: found[0] };
}

const SCRIPT_PREFERENCE = ['dev', 'start', 'serve'] as const;

export interface RecipeSuggestion {
  recipe: Recipe | null;
  reasons: string[];
}

/**
 * Guesses a recipe for a Node project from package.json and its lockfile. It only reads the
 * project; nothing is saved or confirmed.
 */
export function suggestNodeRecipe(projectDir: string): RecipeSuggestion {
  const reasons: string[] = [];
  const pkgPath = join(projectDir, 'package.json');
  if (!existsSync(pkgPath)) return { recipe: null, reasons: ['no package.json in the project root'] };

  let scripts: Record<string, unknown> = {};
  try {
    const pkg: unknown = JSON.parse(readFileSync(pkgPath, 'utf8'));
    if (isPlainObject(pkg) && isPlainObject(pkg.scripts)) scripts = pkg.scripts;
  } catch (error) {
    return { recipe: null, reasons: [`package.json could not be parsed: ${(error as Error).message}`] };
  }

  const detected = detectPackageManager(projectDir);
  const manager = detected.manager;
  reasons.push(detected.lockfile === null ? 'no lockfile found, so using npm' : `found ${detected.lockfile}, so using ${manager}`);

  const script = SCRIPT_PREFERENCE.find((name) => typeof scripts[name] === 'string');
  if (script === undefined) {
    reasons.push(`package.json has no "${SCRIPT_PREFERENCE.join('", "')}" script`);
    return { recipe: null, reasons };
  }
  reasons.push(`using the "${script}" script`);
  reasons.push('assuming the script reads the port from $PORT and answers on http://127.0.0.1');
  if (/\b(vite|astro|webpack-dev-server)\b/.test(String(scripts[script]))) {
    reasons.push('this script looks like it may ignore $PORT; if the start times out, write a recipe with an explicit port');
  }

  return {
    recipe: { command: [manager, 'run', script], ready: { kind: 'http' } },
    reasons,
  };
}
