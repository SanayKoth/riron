import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { MAX_BODY_BYTES } from '../../src/index.js';
import { buildHooksConfig } from '../../src/hook/config.js';
import { HOOK_SCRIPT } from '../helpers/forwarder.js';
import { makeTempDir } from '../helpers/git.js';

describe('hooks-config', () => {
  it('builds a command-form entry (no shell) for Stop, SubagentStop and UserPromptSubmit', () => {
    const config = buildHooksConfig({ execPath: '/node', hookPath: '/h/riron-hook.ts' });
    expect(Object.keys(config.hooks).sort()).toEqual(['Stop', 'SubagentStop', 'UserPromptSubmit']);
    for (const groups of Object.values(config.hooks)) {
      expect(groups).toEqual([
        { hooks: [{ type: 'command', command: '/node', args: ['--no-warnings', '/h/riron-hook.ts'], timeout: 5 }] },
      ]);
      expect(groups[0]).not.toHaveProperty('matcher');
    }
  });

  it('appends --home when given', () => {
    const config = buildHooksConfig({ execPath: '/node', hookPath: '/h/riron-hook.ts', home: '/riron/home' });
    expect(config.hooks.Stop?.[0]?.hooks[0]?.args).toEqual(['--no-warnings', '/h/riron-hook.ts', '--home', '/riron/home']);
  });

  it('the CLI prints only the JSON on stdout, a note on stderr, and writes nothing', async () => {
    // Run in-process (not via a tsx child process): the module prints on import.
    const home = makeTempDir();
    vi.stubEnv('RIRON_HOME', home);
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await import('../../src/cli/hooks-config.js');
      expect(out).toHaveBeenCalledTimes(1);
      expect(err).toHaveBeenCalledTimes(1);
      const parsed = JSON.parse(String(out.mock.calls[0]?.[0]));
      const entry = parsed.hooks.Stop[0].hooks[0];
      expect(entry.command).toBe(process.execPath);
      expect(entry.args).toEqual(['--no-warnings', HOOK_SCRIPT, '--home', home]);
      expect(entry.timeout).toBe(5);
      expect(Object.keys(parsed.hooks).sort()).toEqual(['Stop', 'SubagentStop', 'UserPromptSubmit']);
      const note = String(err.mock.calls[0]?.[0]);
      expect(note).toContain('.claude/settings.local.json');
      expect(note).toContain(process.execPath);
      expect(note).toMatch(/regenerate it after changing Node versions/);
      expect(note).not.toContain('\n');
    } finally {
      out.mockRestore();
      err.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});

describe('forwarder source', () => {
  const source = readFileSync(HOOK_SCRIPT, 'utf8');

  it('keeps its duplicated body cap in sync with the server', () => {
    expect(source).toContain(`const MAX_BODY_BYTES = 1024 * 1024;`);
    expect(MAX_BODY_BYTES).toBe(1024 * 1024);
  });

  it('is self-contained: only node: imports, no relative imports', () => {
    const specifiers = [...source.matchAll(/^import\s.*?from\s+'([^']+)';$/gm)].map((m) => m[1]);
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) expect(specifier).toMatch(/^node:/);
  });
});
