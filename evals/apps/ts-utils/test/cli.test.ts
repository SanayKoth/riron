import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

// These tests run the real command line, so they do not import anything from src/.
const bin = new URL('../bin/ts-utils.js', import.meta.url).pathname;

function run(...args: string[]): string {
  return execFileSync(process.execPath, [bin, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trimEnd();
}

describe('ts-utils command line', () => {
  it('prints the version', () => {
    expect(run('--version')).toBe('1.0.0');
  });

  it('prints a slug', () => {
    expect(run('slug', 'Hello', 'World')).toBe('hello-world');
  });

  it('counts words', () => {
    expect(run('words', 'one two three')).toBe('3');
  });

  it('prints a summary table with two decimals', () => {
    expect(run('stats', '1', '2', '4', '9')).toBe(['count   4', 'mean    4.00', 'median  3.00', 'min     1', 'max     9'].join('\n'));
  });
});
