import { appendFileSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DELIVERIES_FILE,
  MAX_DELIVERY_LINE_BYTES,
  appendDelivery,
  createRecord,
  isDelivered,
  listRecords,
  readDeliveries,
  readRecord,
  withdrawRecord,
} from '../../src/handoff/index.js';
import { createRepo, makeTempDir } from '../helpers/git.js';
import { projectHandoffDir, seedRecord } from '../helpers/handoff.js';

const mode = (path: string) => statSync(path).mode & 0o777;
const line = (handoffId: string, via: 'mcp' | 'prompt', extra: object = {}) => ({ handoffId, via, at: '2026-12-01T12:00:00.000Z', ...extra });

describe('record store', () => {
  it('writes records atomically with mode 0600 in a 0700 folder and leaves no temp files', () => {
    const home = makeTempDir();
    const root = createRepo();
    const record = seedRecord(home, root, { via: 'mcp' });
    const dir = projectHandoffDir(home, root);
    expect(readdirSync(dir)).toEqual([`${record.id}.json`]);
    expect(mode(join(dir, `${record.id}.json`))).toBe(0o600);
    expect(mode(dir)).toBe(0o700);
    expect(readRecord(dir, record.id)).toEqual(record);
  });

  it('refuses to overwrite an existing id when creating', () => {
    const home = makeTempDir();
    const root = createRepo();
    const record = seedRecord(home, root, { via: 'mcp' });
    expect(() => seedRecordWithId(home, root, record.id)).toThrow(/EEXIST/);
  });

  it('withdraw rewrites only the state (and withdrawnAt), atomically, keeping mode 0600', () => {
    const home = makeTempDir();
    const root = createRepo();
    const record = seedRecord(home, root, { via: 'prompt' });
    const dir = projectHandoffDir(home, root);
    const withdrawn = withdrawRecord(dir, record, new Date('2026-12-02T00:00:00Z'));
    expect(withdrawn).toEqual({ ...record, state: 'withdrawn', withdrawnAt: '2026-12-02T00:00:00.000Z' });
    expect(readRecord(dir, record.id)).toEqual(withdrawn);
    expect(readdirSync(dir)).toEqual([`${record.id}.json`]);
    expect(mode(join(dir, `${record.id}.json`))).toBe(0o600);
  });

  it('skips malformed record files and reports them', () => {
    const home = makeTempDir();
    const root = createRepo();
    const good = seedRecord(home, root, { via: 'mcp' });
    const dir = projectHandoffDir(home, root);
    writeFileSync(join(dir, 'h-deadbeef.json'), '{not json');
    writeFileSync(join(dir, 'h-feedface.json'), JSON.stringify({ id: 'h-feedface' }));
    const skipped: string[] = [];
    expect(listRecords(dir, (m) => skipped.push(m)).map((r) => r.id)).toEqual([good.id]);
    expect(skipped).toHaveLength(2);
  });

  it('never reads outside the folder for an id that is not h- plus 8 hex', () => {
    const home = makeTempDir();
    expect(readRecord(home, '../token')).toBeNull();
  });
});

describe('delivery log', () => {
  it('computes delivered state from the log, per path', () => {
    const home = makeTempDir();
    const root = createRepo();
    const mcp = seedRecord(home, root, { via: 'mcp' });
    const prompt = seedRecord(home, root, { via: 'prompt' });
    const dir = projectHandoffDir(home, root);

    appendDelivery(dir, line(mcp.id, 'prompt'));
    appendDelivery(dir, line(prompt.id, 'mcp'));
    let lines = readDeliveries(dir);
    expect(isDelivered(lines, mcp)).toBe(false); // a prompt line does not deliver an mcp record
    expect(isDelivered(lines, prompt)).toBe(false); // an mcp line does not deliver a prompt record

    appendDelivery(dir, line(mcp.id, 'mcp'));
    appendDelivery(dir, line(prompt.id, 'prompt', { sessionId: 's1' }));
    lines = readDeliveries(dir);
    expect(isDelivered(lines, mcp)).toBe(true);
    expect(isDelivered(lines, prompt)).toBe(true);
    expect(lines).toHaveLength(4);
  });

  it('appends one line per call with mode 0600, keeping every line under 1 KB', () => {
    const home = makeTempDir();
    const root = createRepo();
    const record = seedRecord(home, root, { via: 'prompt' });
    const dir = projectHandoffDir(home, root);
    appendDelivery(dir, line(record.id, 'prompt', { sessionId: 's'.repeat(5000), promptId: 'p'.repeat(5000) }));
    appendDelivery(dir, line(record.id, 'prompt'));
    const file = join(dir, DELIVERIES_FILE);
    expect(mode(file)).toBe(0o600);
    const raw = readFileSync(file, 'utf8');
    expect(raw.endsWith('\n')).toBe(true);
    for (const l of raw.trimEnd().split('\n')) expect(Buffer.byteLength(l) + 1).toBeLessThan(MAX_DELIVERY_LINE_BYTES);
    expect(readDeliveries(dir)).toHaveLength(2);
  });

  it('skips a malformed line and a partial last line, and reports them', () => {
    const home = makeTempDir();
    const root = createRepo();
    const record = seedRecord(home, root, { via: 'prompt' });
    const dir = projectHandoffDir(home, root);
    appendDelivery(dir, line(record.id, 'prompt'));
    const file = join(dir, DELIVERIES_FILE);
    appendFileSync(file, 'garbage\n{"handoffId":"h-00000000","via":"nope"}\n{"handoffId":"' + record.id + '","via":"mc');
    const skipped: string[] = [];
    const lines = readDeliveries(dir, (m) => skipped.push(m));
    expect(lines).toHaveLength(1);
    expect(skipped).toHaveLength(3);
    expect(skipped.at(-1)).toMatch(/partial line 4/);
  });

  it('a missing log is an empty log', () => {
    expect(readDeliveries(makeTempDir())).toEqual([]);
  });

  it('recording deliveries changes no record file (bytes and mtime)', async () => {
    const home = makeTempDir();
    const root = createRepo();
    const a = seedRecord(home, root, { via: 'mcp' });
    const b = seedRecord(home, root, { via: 'prompt' });
    const dir = projectHandoffDir(home, root);
    const snap = () =>
      [a, b].map((r) => {
        const file = join(dir, `${r.id}.json`);
        return { bytes: readFileSync(file, 'utf8'), mtime: statSync(file).mtimeMs, ino: statSync(file).ino };
      });
    const before = snap();
    await new Promise((r) => setTimeout(r, 30));
    appendDelivery(dir, line(a.id, 'mcp'));
    appendDelivery(dir, line(b.id, 'prompt', { sessionId: 's' }));
    expect(snap()).toEqual(before);
  });
});

// Tries to create a record with a taken id.
function seedRecordWithId(home: string, root: string, id: string): void {
  const existing = readRecord(projectHandoffDir(home, root), id);
  if (existing === null) throw new Error('missing');
  createRecord(projectHandoffDir(home, root), existing);
}
