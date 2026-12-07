import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { detectPackageManager } from '../run/recipe.js';
import type { PackageManager } from '../run/recipe.js';
import { CHECK_IDS } from './types.js';
import type { CheckId } from './types.js';

/** The script names tried for each check, in order; the first one the project has wins. */
export const SCRIPT_NAMES: Readonly<Record<CheckId, readonly string[]>> = {
  build: ['build'],
  typecheck: ['typecheck', 'type-check', 'tsc', 'check-types'],
  lint: ['lint'],
  test: ['test'],
};

/** What `npm init` writes as the `test` script: not a test suite. */
export const NPM_DEFAULT_TEST_SCRIPT = 'echo "Error: no test specified" && exit 1';

export type TestRunner = 'vitest' | 'jest';

export interface DetectedCheck {
  id: CheckId;
  /** `typecheck`, `tsc`, ... */
  scriptName: string;
  scriptText: string;
}

/** A `test` script that is one plain Vitest or Jest command, which Riron can run with a JSON reporter. */
export interface TestCommand {
  runner: TestRunner;
  /** The script's own arguments, after the runner's name. */
  args: string[];
}

export interface ProjectChecks {
  packageManager: PackageManager;
  lockfile: string | null;
  checks: Partial<Record<CheckId, DetectedCheck>>;
  /** Set when the `test` script is one plain Vitest or Jest command and the project depends on it. */
  testCommand: TestCommand | null;
  /** Why per-test comparison is not used for a `test` script that mentions a runner. */
  testNote?: string;
  warnings: string[];
}

/**
 * Splits a script into words when it is one plain command: quotes are understood, but any shell
 * syntax (`&&`, pipes, redirects, `$`, backticks, parentheses, `;`, environment prefixes) gives null.
 */
export function parseSimpleCommand(text: string): string[] | null {
  const words: string[] = [];
  let current = '';
  let started = false;
  let quote: '"' | "'" | null = null;
  for (const char of text.trim()) {
    if (quote !== null) {
      if (char === quote) quote = null;
      else if (quote === '"' && (char === '$' || char === '`' || char === '\\')) return null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (char === '\n') return null;
      if (started) words.push(current);
      current = '';
      started = false;
    } else if ('&|;<>$`()\\{}*?!~#'.includes(char)) {
      return null;
    } else {
      current += char;
      started = true;
    }
  }
  if (quote !== null) return null;
  if (started) words.push(current);
  if (words.length === 0 || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0] as string)) return null;
  return words;
}

function dependencyNames(pkg: Record<string, unknown>): Set<string> {
  const names = new Set<string>();
  for (const field of ['dependencies', 'devDependencies']) {
    const value = pkg[field];
    if (typeof value === 'object' && value !== null) for (const name of Object.keys(value)) names.add(name);
  }
  return names;
}

/**
 * Reads the project's `package.json` and lockfile (never anything else) and decides which of the
 * four checks exist. A check without a matching script is simply missing from `checks`.
 */
export function detectChecks(dir: string): ProjectChecks {
  const { manager, lockfile } = detectPackageManager(dir);
  const result: ProjectChecks = { packageManager: manager, lockfile, checks: {}, testCommand: null, warnings: [] };
  let pkg: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not a JSON object');
    pkg = parsed as Record<string, unknown>;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') result.warnings.push(`package.json could not be read: ${(error as Error).message}`);
    return result;
  }
  const scripts =
    typeof pkg.scripts === 'object' && pkg.scripts !== null ? (pkg.scripts as Record<string, unknown>) : ({} as Record<string, unknown>);

  for (const id of CHECK_IDS) {
    for (const name of SCRIPT_NAMES[id]) {
      const text = scripts[name];
      if (typeof text !== 'string' || text.trim() === '') continue;
      if (id === 'test' && text.trim() === NPM_DEFAULT_TEST_SCRIPT) break;
      result.checks[id] = { id, scriptName: name, scriptText: text };
      break;
    }
  }

  const test = result.checks.test;
  if (test !== undefined) {
    const words = parseSimpleCommand(test.scriptText);
    const runner = words?.[0] === 'vitest' || words?.[0] === 'jest' ? words[0] : null;
    if (words !== null && runner !== null && dependencyNames(pkg).has(runner)) {
      result.testCommand = { runner, args: words.slice(1) };
    } else if (/\b(vitest|jest)\b/.test(test.scriptText)) {
      result.testNote = 'the test script is not one plain vitest or jest command, so tests are compared by exit status only';
    }
  }
  return result;
}
