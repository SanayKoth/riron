import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DELIVERIES_FILE, HANDOFF_ID, MAX_DELIVERY_LINE_BYTES, MAX_HANDOFF_CHARS } from '../../src/handoff/index.js';
import { HANDOFF_DIR } from '../../src/home/index.js';
import { MCP_SCRIPT } from '../helpers/handoff.js';

describe('riron-mcp source', () => {
  const source = readFileSync(MCP_SCRIPT, 'utf8');

  it('is self-contained: only node: imports, no relative imports', () => {
    const specifiers = [...source.matchAll(/^import\s[^;]*?from\s+'([^']+)';$/gms)].map((m) => m[1]);
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) expect(specifier).toMatch(/^node:/);
    expect(source).not.toMatch(/\brequire\(|import\(/);
  });

  it('uses only erasable TypeScript (no enums, namespaces or parameter properties)', () => {
    expect(source).not.toMatch(/^\s*(export\s+)?(const\s+)?enum\s/m);
    expect(source).not.toMatch(/^\s*(export\s+)?(declare\s+)?namespace\s/m);
    expect(source).not.toMatch(/constructor\s*\(\s*(private|public|protected|readonly)\s/);
  });

  it('keeps the duplicated record and log constants in step with the engine store', () => {
    expect(source).toContain(`const HANDOFF_ID = ${HANDOFF_ID.toString()};`);
    expect(source).toContain(`const DELIVERIES_FILE = '${DELIVERIES_FILE}';`);
    expect(source).toContain(`const HANDOFF_DIR = '${HANDOFF_DIR}';`);
    expect(source).toContain("via: 'mcp'");
    expect(MAX_DELIVERY_LINE_BYTES).toBe(1024);
    // The delivery line is { handoffId, via, at }: far below the 1 KB limit.
    expect(Buffer.byteLength(`${JSON.stringify({ handoffId: 'h-0a1b2c3d', via: 'mcp', at: new Date().toISOString() })}\n`)).toBeLessThan(MAX_DELIVERY_LINE_BYTES);
  });

  it('can return any frozen text the engine builds in one result', () => {
    expect(MAX_HANDOFF_CHARS).toBeLessThan(Number(/const MAX_RESULT_CHARS = ([\d]+);/.exec(source)?.[1]));
  });

  it('names no claude binary and spawns nothing', () => {
    expect(source).not.toMatch(/child_process/);
  });
});
