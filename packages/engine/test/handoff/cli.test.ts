import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { appendDelivery, findRecordById, listRecords, runHandoffCommand } from '../../src/handoff/index.js';
import type { HandoffIo } from '../../src/handoff/index.js';
import { createRepo, git, makeTempDir } from '../helpers/git.js';
import { makeFinding, makeReport, projectHandoffDir, writeInspectionFile } from '../helpers/handoff.js';

interface Run {
  code: number;
  out: string;
  err: string;
  asked: string[];
}

async function run(home: string, cwd: string, argv: string[], options: { isTTY?: boolean; answer?: string } = {}): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const io: HandoffIo = {
    home,
    cwd,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    isTTY: options.isTTY ?? true,
    ask: async (q) => {
      asked.push(q);
      return options.answer ?? 'n';
    },
  };
  const code = await runHandoffCommand(argv, io);
  return { code, out: out.join('\n'), err: err.join('\n'), asked };
}

function setup() {
  const home = makeTempDir();
  const root = createRepo();
  const name = writeInspectionFile(home, root, makeReport([makeFinding(), makeFinding({ summary: 'second finding' })]));
  return { home, root, name };
}

/** Every file and folder under a path, sorted. */
function tree(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[]).sort();
}

describe('handoff accept', () => {
  it('prints the exact text, asks the question and writes the record only on y', async () => {
    const { home, root, name } = setup();
    const result = await run(home, root, ['accept', root, '--finding', '1', '--via', 'mcp'], { answer: 'y' });
    expect(result.code).toBe(0);
    expect(result.asked).toEqual(['Send this to your Claude Code via mcp? [y/N] ']);
    const records = listRecords(projectHandoffDir(home, root));
    expect(records).toHaveLength(1);
    const record = records[0]!;
    expect(record).toMatchObject({ projectRoot: root, inspection: name, finding: 1, via: 'mcp', state: 'accepted' });
    expect(record.id).toMatch(/^h-[0-9a-f]{8}$/);
    expect(record.textSha256).toMatch(/^[0-9a-f]{64}$/);
    // The user saw exactly the text that was frozen.
    expect(result.out).toContain(record.text);
    expect(record.text).toContain(`Riron finding ${record.id} (suspected, not confirmed)`);
    expect(result.out).toContain(`accepted ${record.id} (via mcp)`);
  });

  it('writes nothing on n, on an empty answer, or on anything but y/yes', async () => {
    const { home, root } = setup();
    for (const answer of ['n', '', 'maybe']) {
      const result = await run(home, root, ['accept', root, '--finding', '1', '--via', 'prompt'], { answer });
      expect(result.code).toBe(0);
      expect(result.out).toContain('Nothing was written');
    }
    expect(tree(home).some((p) => p.startsWith('handoff'))).toBe(false);
  });

  it('without a TTY requires --yes, and then does not ask', async () => {
    const { home, root } = setup();
    const refused = await run(home, root, ['accept', root, '--finding', '1', '--via', 'mcp'], { isTTY: false });
    expect(refused.code).toBe(2);
    expect(refused.err).toContain('pass --yes');
    expect(refused.asked).toEqual([]);
    expect(tree(home).some((p) => p.startsWith('handoff'))).toBe(false);

    const accepted = await run(home, root, ['accept', root, '--finding', '1', '--via', 'mcp', '--yes'], { isTTY: false });
    expect(accepted.code).toBe(0);
    expect(accepted.asked).toEqual([]);
    expect(listRecords(projectHandoffDir(home, root))).toHaveLength(1);
  });

  it('has no default for --via and rejects bad values', async () => {
    const { home, root } = setup();
    for (const via of [[], ['--via', 'clipboard']]) {
      const result = await run(home, root, ['accept', root, '--finding', '1', '--yes', ...via]);
      expect(result.code).toBe(2);
      expect(result.err).toContain('--via mcp|prompt is required');
    }
  });

  it('refuses the same finding twice, unless the earlier record is withdrawn', async () => {
    const { home, root } = setup();
    const args = ['accept', root, '--finding', '1', '--via', 'mcp', '--yes'];
    expect((await run(home, root, args)).code).toBe(0);
    const again = await run(home, root, ['accept', root, '--finding', '1', '--via', 'prompt', '--yes']);
    expect(again.code).toBe(2);
    expect(again.err).toMatch(/already accepted as h-[0-9a-f]{8}/);
    expect(listRecords(projectHandoffDir(home, root))).toHaveLength(1);

    // A different finding is fine.
    expect((await run(home, root, ['accept', root, '--finding', '2', '--via', 'mcp', '--yes'])).code).toBe(0);

    // Pick finding 1's record by its finding number, not by position: both records can share a
    // createdAt millisecond, and then listRecords orders them by their random ids.
    const first = listRecords(projectHandoffDir(home, root)).find((record) => record.finding === 1)!;
    expect((await run(home, root, ['withdraw', first.id])).code).toBe(0);
    expect((await run(home, root, args)).code).toBe(0);
    expect(listRecords(projectHandoffDir(home, root))).toHaveLength(3);
  });

  it('rejects an out-of-range finding, a missing inspection, a non-root path and a non-repo', async () => {
    const { home, root, name } = setup();
    expect((await run(home, root, ['accept', root, '--finding', '3', '--via', 'mcp', '--yes'])).err).toContain('from 1 to 2');
    expect((await run(home, root, ['accept', root, '--finding', '0', '--via', 'mcp', '--yes'])).err).toContain('start at 1');
    expect((await run(home, root, ['accept', root, '--inspection', '20200101T000000Z-aaaaaaaa', '--finding', '1', '--via', 'mcp', '--yes'])).err).toContain('cannot read the report');
    expect((await run(home, root, ['accept', root, '--inspection', 'nope', '--finding', '1', '--via', 'mcp', '--yes'])).err).toContain('not an inspection name');
    const named = await run(home, root, ['accept', root, '--inspection', name, '--finding', '1', '--via', 'mcp', '--yes']);
    expect(named.code).toBe(0);

    mkdirSync(join(root, 'sub'));
    const sub = await run(home, root, ['accept', 'sub', '--finding', '1', '--via', 'mcp', '--yes']);
    expect(sub.code).toBe(2);
    expect(sub.err).toContain('pass the repository root');
    expect((await run(home, makeTempDir(), ['accept', '.', '--finding', '1', '--via', 'mcp', '--yes'])).err).toContain('not inside a git repository');
  });

  it('writes only inside RIRON_HOME and leaves the project alone', async () => {
    const { home, root } = setup();
    const before = { files: tree(root), status: git(root, ['status', '--porcelain']).stdout, refs: git(root, ['for-each-ref']).stdout };
    await run(home, root, ['accept', root, '--finding', '1', '--via', 'mcp', '--yes']);
    expect(tree(root)).toEqual(before.files);
    expect(git(root, ['status', '--porcelain']).stdout).toBe(before.status);
    expect(git(root, ['for-each-ref']).stdout).toBe(before.refs);
    expect(tree(home).filter((p) => !p.startsWith('inspections') && !p.startsWith('handoff'))).toEqual([]);
  });
});

describe('handoff list, show and withdraw', () => {
  it('list shows id, via, state, created, deliveries from the log, and the summary', async () => {
    const { home, root } = setup();
    expect((await run(home, root, ['list', root])).out).toBe('no accepted findings for this project.');
    await run(home, root, ['accept', root, '--finding', '1', '--via', 'prompt', '--yes']);
    await run(home, root, ['accept', root, '--finding', '2', '--via', 'mcp', '--yes']);
    // Pick by `via`, not by position: both records can share a createdAt millisecond, and then
    // listRecords orders them by their random ids.
    const records = listRecords(projectHandoffDir(home, root));
    const first = records.find((record) => record.via === 'prompt') as ReturnType<typeof listRecords>[number];
    const second = records.find((record) => record.via === 'mcp') as ReturnType<typeof listRecords>[number];
    const dir = projectHandoffDir(home, root);
    appendDelivery(dir, { handoffId: first.id, via: 'prompt', at: '2026-12-01T12:34:56.000Z', sessionId: 'sess-9' });
    const listed = await run(home, root, ['list', root]);
    expect(listed.code).toBe(0);
    expect(listed.out).toContain(`${first.id}  prompt  accepted  created ${first.createdAt}  deliveries: 2026-12-01T12:34:56.000Z via prompt (session sess-9)`);
    expect(listed.out).toContain(`${second.id}  mcp  accepted  created ${second.createdAt}  deliveries: not delivered`);
    expect(listed.out).toContain(first.summary);
    expect(listed.out).toContain('second finding');
  });

  it('show prints the record and its text; an unknown id is an error', async () => {
    const { home, root } = setup();
    await run(home, root, ['accept', root, '--finding', '1', '--via', 'mcp', '--yes']);
    const record = listRecords(projectHandoffDir(home, root))[0]!;
    const shown = await run(home, root, ['show', record.id]);
    expect(shown.code).toBe(0);
    expect(shown.out).toContain(`"id": "${record.id}"`);
    expect(shown.out).toContain('"via": "mcp"');
    expect(shown.out.endsWith(record.text)).toBe(true);
    expect((await run(home, root, ['show', 'h-00000000'])).code).toBe(2);
    expect((await run(home, root, ['show', '../token'])).code).toBe(2);
  });

  it('withdraw sets the state, rewrites nothing else, and is idempotent', async () => {
    const { home, root } = setup();
    await run(home, root, ['accept', root, '--finding', '1', '--via', 'mcp', '--yes']);
    const record = listRecords(projectHandoffDir(home, root))[0]!;
    const file = join(projectHandoffDir(home, root), `${record.id}.json`);
    expect((await run(home, root, ['withdraw', record.id])).out).toContain(`withdrawn ${record.id}`);
    const after = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(after).toMatchObject({ ...record, state: 'withdrawn' });
    expect(typeof after.withdrawnAt).toBe('string');
    expect(findRecordById(join(home, 'handoff'), record.id)?.record.state).toBe('withdrawn');
    expect((await run(home, root, ['withdraw', record.id])).out).toContain('already withdrawn');
    expect((await run(home, root, ['withdraw', 'h-00000000'])).code).toBe(2);
  });

  it('prints usage for an unknown command', async () => {
    const { home, root } = setup();
    const result = await run(home, root, ['frobnicate']);
    expect(result.code).toBe(2);
    expect(result.err).toContain('Usage');
  });
});
