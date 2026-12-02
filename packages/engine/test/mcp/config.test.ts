import { readdirSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MCP_ALLOW_RULE, buildMcpAddArgs, buildMcpAddCommand, shellQuote } from '../../src/mcp/config.js';
import { makeTempDir } from '../helpers/git.js';
import { MCP_SCRIPT } from '../helpers/handoff.js';

describe('mcp-config builder', () => {
  it('builds the claude mcp add arguments with the -- separator and no env by default', () => {
    expect(buildMcpAddArgs({ execPath: '/node', serverPath: '/s/riron-mcp.ts' })).toEqual([
      'mcp', 'add', '--transport', 'stdio', '--scope', 'local', 'riron', '--', '/node', '--no-warnings', '/s/riron-mcp.ts',
    ]);
  });

  it('adds --env RIRON_HOME=... only when a home is given', () => {
    expect(buildMcpAddArgs({ execPath: '/node', serverPath: '/s/m.ts', home: '/h' })).toEqual([
      'mcp', 'add', '--transport', 'stdio', '--scope', 'local', '--env', 'RIRON_HOME=/h', 'riron', '--', '/node', '--no-warnings', '/s/m.ts',
    ]);
    expect(buildMcpAddArgs({ execPath: '/node', serverPath: '/s/m.ts', home: '' })).not.toContain('--env');
  });

  it('quotes for a POSIX shell only where needed', () => {
    expect(shellQuote('/usr/local/bin/node')).toBe('/usr/local/bin/node');
    expect(shellQuote('RIRON_HOME=/a b')).toBe("'RIRON_HOME=/a b'");
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
    expect(buildMcpAddCommand({ execPath: '/n o/node', serverPath: '/s/m.ts' })).toBe(
      "claude mcp add --transport stdio --scope local riron -- '/n o/node' --no-warnings /s/m.ts",
    );
  });
});

describe('mcp-config CLI', () => {
  it('prints the command with absolute paths on stdout, notes and the allow rule on stderr, and writes nothing', async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    const before = { home: readdirSync(home), cwd: readdirSync(cwd) };
    vi.stubEnv('RIRON_HOME', home);
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const previous = process.cwd();
    process.chdir(cwd);
    try {
      vi.resetModules();
      await import('../../src/cli/mcp-config.js');
      expect(out).toHaveBeenCalledTimes(1);
      const command = String(out.mock.calls[0]?.[0]);
      expect(command).toBe(`claude mcp add --transport stdio --scope local --env RIRON_HOME=${home} riron -- ${process.execPath} --no-warnings ${MCP_SCRIPT}`);
      expect(command.split(' ')).toContain('--');
      expect(isAbsolute(process.execPath)).toBe(true);
      expect(isAbsolute(MCP_SCRIPT)).toBe(true);
      expect(command).not.toContain('\n');
      const notes = err.mock.calls.map((c) => String(c[0])).join('\n');
      expect(MCP_ALLOW_RULE).toBe('mcp__riron__*');
      expect(notes).toContain('mcp__riron__*');
      expect(notes).toContain(process.execPath);
      expect(notes).toMatch(/Nothing was run and nothing was written/);
      expect(notes).toMatch(/never runs claude/);
      expect(notes).toMatch(/regenerate it after changing Node versions/);
    } finally {
      process.chdir(previous);
      out.mockRestore();
      err.mockRestore();
      vi.unstubAllEnvs();
    }
    expect({ home: readdirSync(home), cwd: readdirSync(cwd) }).toEqual(before);
  });

  it('leaves out --env when RIRON_HOME is not set', async () => {
    vi.stubEnv('RIRON_HOME', '');
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      vi.resetModules();
      await import('../../src/cli/mcp-config.js');
      expect(String(out.mock.calls[0]?.[0])).toBe(`claude mcp add --transport stdio --scope local riron -- ${process.execPath} --no-warnings ${MCP_SCRIPT}`);
    } finally {
      out.mockRestore();
      err.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});
