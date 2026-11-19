import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cleanupIncompleteExports, INCOMPLETE_MARKER } from '../../src/index.js';
import { makeTempDir } from '../helpers/git.js';

describe('cleanupIncompleteExports', () => {
  it('15. removes folders with the marker and keeps folders without it', async () => {
    const root = makeTempDir('riron-exports-');
    const interrupted = join(root, 'run-1');
    const complete = join(root, 'run-2');
    mkdirSync(join(interrupted, 'nested'), { recursive: true });
    writeFileSync(join(interrupted, INCOMPLETE_MARKER), '');
    writeFileSync(join(interrupted, 'nested', 'half-written.txt'), 'x');
    mkdirSync(complete);
    writeFileSync(join(complete, 'file.txt'), 'keep me');
    writeFileSync(join(root, 'loose-file.txt'), 'not a folder');

    const removed = await cleanupIncompleteExports(root);

    expect(removed).toEqual([interrupted]);
    expect(existsSync(interrupted)).toBe(false);
    expect(existsSync(join(complete, 'file.txt'))).toBe(true);
    expect(existsSync(join(root, 'loose-file.txt'))).toBe(true);
  });

  it('returns [] for a missing root and never follows symlinks', async () => {
    const root = makeTempDir('riron-exports-');
    expect(await cleanupIncompleteExports(join(root, 'nope'))).toEqual([]);

    if (process.platform !== 'win32') {
      const outside = makeTempDir('riron-outside-');
      writeFileSync(join(outside, INCOMPLETE_MARKER), '');
      writeFileSync(join(outside, 'precious.txt'), 'x');
      symlinkSync(outside, join(root, 'link'));
      expect(await cleanupIncompleteExports(root)).toEqual([]);
      expect(existsSync(join(outside, 'precious.txt'))).toBe(true);
    }
  });
});
