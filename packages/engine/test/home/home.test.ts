import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ENGINE_FILE,
  TOKEN_FILE,
  ensureHome,
  ensureToken,
  readEngineInfo,
  removeEngineInfo,
  resolveHomeDir,
  writeEngineInfo,
} from '../../src/index.js';
import { startWatch } from '../../src/watch/index.js';
import { makeTempDir } from '../helpers/git.js';

const mode = (path: string) => statSync(path).mode & 0o777;

describe('riron home', () => {
  it('uses RIRON_HOME when set, else ~/.riron', () => {
    expect(resolveHomeDir({ RIRON_HOME: '/x/y' })).toBe('/x/y');
    expect(resolveHomeDir({})).toMatch(/\.riron$/);
  });

  it('creates the home with mode 0700', () => {
    const home = join(makeTempDir(), 'nested', 'home');
    ensureHome(home);
    expect(mode(home)).toBe(0o700);
  });

  it('creates a 64-hex token with mode 0600 and returns the same one next time', () => {
    const home = makeTempDir();
    const token = ensureToken(home);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(mode(join(home, TOKEN_FILE))).toBe(0o600);
    expect(ensureToken(home)).toBe(token);
    expect(readFileSync(join(home, TOKEN_FILE), 'utf8')).toBe(token);
  });

  it('fixes a token file with mode 0644 to 0600 and keeps its content', () => {
    const home = makeTempDir();
    const token = 'ab'.repeat(32);
    const file = join(home, TOKEN_FILE);
    writeFileSync(file, token);
    chmodSync(file, 0o644);
    expect(ensureToken(home)).toBe(token);
    expect(mode(file)).toBe(0o600);
  });

  it('refuses a malformed token file without overwriting it', () => {
    const home = makeTempDir();
    const file = join(home, TOKEN_FILE);
    writeFileSync(file, 'not a token');
    expect(() => ensureToken(home)).toThrow(/malformed/);
    expect(readFileSync(file, 'utf8')).toBe('not a token');
  });

  it('writes engine.json atomically with mode 0600 and removes it only for our pid', () => {
    const home = makeTempDir();
    writeEngineInfo(home, { port: 1234, pid: 42, startedAt: '2026-01-01T00:00:00.000Z' });
    const file = join(home, ENGINE_FILE);
    expect(mode(file)).toBe(0o600);
    expect(readEngineInfo(home)).toEqual({ port: 1234, pid: 42, startedAt: '2026-01-01T00:00:00.000Z' });

    expect(removeEngineInfo(home, 43)).toBe(false);
    expect(existsSync(file)).toBe(true);
    expect(removeEngineInfo(home, 42)).toBe(true);
    expect(existsSync(file)).toBe(false);
  });

  it('writes engine.json when the engine starts listening and removes it on shutdown', async () => {
    const home = makeTempDir();
    const engine = await startWatch({ home, log: () => {} });
    const info = readEngineInfo(home);
    expect(info).toMatchObject({ port: engine.port, pid: process.pid });
    expect(Number.isNaN(Date.parse(info?.startedAt ?? ''))).toBe(false);
    expect(mode(join(home, ENGINE_FILE))).toBe(0o600);

    await engine.close();
    expect(existsSync(join(home, ENGINE_FILE))).toBe(false);
  });

  it('does not remove an engine.json that another engine has replaced', async () => {
    const home = makeTempDir();
    const engine = await startWatch({ home, log: () => {} });
    writeEngineInfo(home, { port: 9, pid: process.pid + 1, startedAt: new Date().toISOString() });
    await engine.close();
    expect(readEngineInfo(home)?.pid).toBe(process.pid + 1);
  });
});

