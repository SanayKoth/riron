import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('../../src', import.meta.url));

function sourceFiles(dir: string): string[] {
  return (readdirSync(dir, { withFileTypes: true, recursive: true }) as Array<{ name: string; parentPath: string; isFile(): boolean }>)
    .filter((e) => e.isFile() && /\.ts$/.test(e.name))
    .map((e) => join(e.parentPath, e.name));
}

/** The first argument text of every spawn/exec/fork call in a source file. */
export function processCallArguments(source: string): string[] {
  const calls = /\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|fork)\s*(?:<[^>]*>)?\s*\(\s*([^,)]*)/g;
  return [...source.matchAll(calls)].map((m) => m[1] ?? '');
}

describe('Riron never runs Claude Code', () => {
  const files = sourceFiles(SRC);

  it('scans the source tree', () => {
    expect(files.length).toBeGreaterThan(30);
  });

  it('no source file spawns or execs something whose first argument contains "claude"', () => {
    const offenders: string[] = [];
    for (const file of files) {
      for (const first of processCallArguments(readFileSync(file, 'utf8'))) {
        if (/claude/i.test(first)) offenders.push(`${file}: ${first}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('the scan itself catches the call shapes it is meant to catch', () => {
    expect(processCallArguments("spawn('claude', ['mcp'])")).toEqual(["'claude'"]);
    expect(processCallArguments("await execFile(\n  'claude',\n  [])")).toEqual(["'claude'"]);
    expect(processCallArguments('execSync(`claude mcp list`)')).toEqual(['`claude mcp list`']);
    expect(processCallArguments("spawn(process.execPath, ['x'])")).toEqual(['process.execPath']);
    expect(processCallArguments('/\\d+/.exec(text)')).toEqual(['text']);
  });

  it('the engine builds no path into Claude Code state: ~/.claude, ~/.claude.json, transcripts or credentials', () => {
    for (const file of files) {
      const lines = readFileSync(file, 'utf8')
        .split('\n')
        .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l));
      for (const line of lines) {
        // Printed notes may name .claude/settings.local.json; code that opens or joins paths may not.
        if (/\b(join|resolve|readFile|readFileSync|readdir|readdirSync|open|openSync|createReadStream|homedir)\b/.test(line)) {
          expect(line, file).not.toMatch(/\.claude|credentials|transcript/i);
        }
      }
    }
  });
});
