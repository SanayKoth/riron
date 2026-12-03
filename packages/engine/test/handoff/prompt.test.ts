import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PROMPT_TOTAL_CAP, collectPromptContext, readDeliveries } from '../../src/handoff/index.js';
import { ensureToken, startHookServer, startWatch } from '../../src/index.js';
import type { HookServer, WatchEngine } from '../../src/index.js';
import { createRepo, makeTempDir } from '../helpers/git.js';
import { postEvent, projectHandoffDir, promptEvent, seedRecord } from '../helpers/handoff.js';

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
});

async function engine(home: string, log: string[] = []) {
  const token = ensureToken(home);
  const server: HookServer = await startHookServer({
    token,
    onEvent: () => {},
    promptContext: (event) =>
      event.cwd === undefined ? undefined : collectPromptContext({ home, cwd: event.cwd, sessionId: event.sessionId, log: (l) => log.push(l) }),
  });
  closers.push(() => server.close());
  return { token, port: server.port, log };
}

const body = (text: string) => JSON.stringify({ additionalContext: text });

describe('Path B: prompt-submit answers', () => {
  it('answers 200 with the frozen text for an undelivered via:prompt record, and records the delivery', async () => {
    const home = makeTempDir();
    const root = createRepo();
    const record = seedRecord(home, root, { via: 'prompt' });
    const { port, token, log } = await engine(home);

    const result = await postEvent(port, token, promptEvent(root, 'sess-1'));
    expect(result.status).toBe(200);
    expect(result.body).toBe(body(record.text));

    const lines = readDeliveries(projectHandoffDir(home, root));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ handoffId: record.id, via: 'prompt', sessionId: 'sess-1' });
    expect(log).toContain(`delivered ${record.id} to session sess-1 via prompt`);
  });

  it('delivers once: the second prompt-submit gets 204', async () => {
    const home = makeTempDir();
    const root = createRepo();
    seedRecord(home, root, { via: 'prompt' });
    const { port, token } = await engine(home);
    expect((await postEvent(port, token, promptEvent(root))).status).toBe(200);
    expect((await postEvent(port, token, promptEvent(root, 's2'))).status).toBe(204);
    expect(readDeliveries(projectHandoffDir(home, root))).toHaveLength(1);
  });

  it('delivers to a cwd inside the project, and answers 204 for another project, a sibling folder with the same prefix, or no cwd', async () => {
    const home = makeTempDir();
    const root = createRepo();
    const other = createRepo();
    mkdirSync(join(root, 'src'));
    seedRecord(home, root, { via: 'prompt' });
    const { port, token } = await engine(home);
    expect((await postEvent(port, token, promptEvent(other))).status).toBe(204);
    expect((await postEvent(port, token, promptEvent(`${root}-sibling`))).status).toBe(204);
    expect((await postEvent(port, token, { hook_event_name: 'UserPromptSubmit', session_id: 's' })).status).toBe(204); // no cwd
    expect(readDeliveries(projectHandoffDir(home, root))).toHaveLength(0);
    expect((await postEvent(port, token, promptEvent(join(root, 'src')))).status).toBe(200);
  });

  it('never pushes via:mcp records, withdrawn records or records of another project', async () => {
    const home = makeTempDir();
    const root = createRepo();
    const other = createRepo();
    seedRecord(home, root, { via: 'mcp' });
    seedRecord(home, root, { via: 'prompt', state: 'withdrawn' });
    seedRecord(home, other, { via: 'prompt' });
    const { port, token } = await engine(home);
    expect((await postEvent(port, token, promptEvent(root))).status).toBe(204);
    expect(readDeliveries(projectHandoffDir(home, root))).toHaveLength(0);
  });

  it('respects the 9,000-character total across records: the rest waits, in creation order', async () => {
    const home = makeTempDir();
    const root = createRepo();
    const texts = ['A', 'B', 'C'].map((c) => c.repeat(5000));
    const records = texts.map((text) => seedRecord(home, root, { via: 'prompt', text }));
    const { port, token } = await engine(home);
    for (const record of records) {
      const result = await postEvent(port, token, promptEvent(root));
      expect(result.status).toBe(200);
      expect(result.body).toBe(body(record.text));
    }
    expect((await postEvent(port, token, promptEvent(root))).status).toBe(204);

    // Smaller records are joined by a blank line while they fit.
    const root2 = createRepo();
    const small = ['x', 'y', 'z'].map((c) => seedRecord(home, root2, { via: 'prompt', text: c.repeat(4000) }));
    const joined = await postEvent(port, token, promptEvent(root2));
    const text = (JSON.parse(joined.body) as { additionalContext: string }).additionalContext;
    expect(text).toBe(`${small[0]!.text}\n\n${small[1]!.text}`);
    expect(text.length).toBeLessThanOrEqual(PROMPT_TOTAL_CAP);
    expect(readDeliveries(projectHandoffDir(home, root2)).map((l) => l.handoffId)).toEqual([small[0]!.id, small[1]!.id]);
    expect((JSON.parse((await postEvent(port, token, promptEvent(root2))).body) as { additionalContext: string }).additionalContext).toBe(small[2]!.text);
  });

  it('answers Stop, SubagentStop and other events with 204 and delivers nothing', async () => {
    const home = makeTempDir();
    const root = createRepo();
    seedRecord(home, root, { via: 'prompt' });
    const { port, token } = await engine(home);
    for (const name of ['Stop', 'SubagentStop', 'StopFailure', 'SessionStart', 'PreToolUse']) {
      const result = await postEvent(port, token, { hook_event_name: name, session_id: 's', cwd: root });
      expect(result.status, name).toBe(204);
      expect(result.body).toBe('');
    }
    expect(readDeliveries(projectHandoffDir(home, root))).toHaveLength(0);
  });

  it('delivers a record exactly once when many prompt-submits arrive at the same time', async () => {
    const home = makeTempDir();
    const root = createRepo();
    seedRecord(home, root, { via: 'prompt' });
    const { port, token } = await engine(home);
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => postEvent(port, token, promptEvent(root, `s${i}`))));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 204)).toHaveLength(11);
    expect(readDeliveries(projectHandoffDir(home, root))).toHaveLength(1);
  });

  it('answers 204 when the lookup throws, and keeps serving', async () => {
    const home = makeTempDir();
    const token = ensureToken(home);
    const errors: unknown[] = [];
    const server = await startHookServer({
      token,
      onEvent: () => {},
      onError: (e) => errors.push(e),
      promptContext: () => {
        throw new Error('boom');
      },
    });
    closers.push(() => server.close());
    expect((await postEvent(server.port, token, promptEvent('/p'))).status).toBe(204);
    expect((await postEvent(server.port, token, promptEvent('/p'))).status).toBe(204);
    expect(errors).toHaveLength(2);
  });

  it('is wired into the watch engine, which logs the delivery and still reports the event', async () => {
    const home = makeTempDir();
    const root = createRepo();
    const record = seedRecord(home, root, { via: 'prompt' });
    const log: string[] = [];
    const watch: WatchEngine = await startWatch({ home, log: (l) => log.push(l) });
    closers.push(() => watch.close());
    const result = await postEvent(watch.port, ensureToken(home), promptEvent(root, 'sess-7'));
    expect(result.status).toBe(200);
    expect(JSON.parse(result.body)).toEqual({ additionalContext: record.text });
    expect(log).toContain(`delivered ${record.id} to session sess-7 via prompt`);
    expect(log.some((l) => l.startsWith('event prompt-submit (UserPromptSubmit) session=sess-7'))).toBe(true);
    // A stop with nothing to say is still a 204.
    expect((await postEvent(watch.port, ensureToken(home), { hook_event_name: 'SubagentStop', session_id: 's', cwd: root })).status).toBe(204);
  });

  it('10c. through the watch engine, the Path B delivery line carries the promptId; without one the field is absent', async () => {
    const home = makeTempDir();
    const root = createRepo();
    const first = seedRecord(home, root, { via: 'prompt' });
    const second = seedRecord(home, root, { via: 'prompt' });
    const watch: WatchEngine = await startWatch({ home });
    closers.push(() => watch.close());
    const token = ensureToken(home);

    expect((await postEvent(watch.port, token, { ...promptEvent(root, 'sess-p'), prompt_id: 'prompt-abc' })).status).toBe(200);
    // Both records fit in one answer, so both lines carry the id of that prompt.
    const lines = readDeliveries(projectHandoffDir(home, root));
    expect(lines.map((l) => [l.handoffId, l.promptId])).toEqual([
      [first.id, 'prompt-abc'],
      [second.id, 'prompt-abc'],
    ]);
  });

  it('10d. without prompt_id the delivery line has no promptId field', async () => {
    const home = makeTempDir();
    const root = createRepo();
    seedRecord(home, root, { via: 'prompt' });
    const watch: WatchEngine = await startWatch({ home });
    closers.push(() => watch.close());

    expect((await postEvent(watch.port, ensureToken(home), promptEvent(root, 'sess-q'))).status).toBe(200);
    const lines = readDeliveries(projectHandoffDir(home, root));
    expect(lines).toHaveLength(1);
    expect('promptId' in (lines[0] as object)).toBe(false);
  });

  it('reads the log from disk each time, so a delivery by another process counts', async () => {
    const home = makeTempDir();
    const root = createRepo();
    const record = seedRecord(home, root, { via: 'prompt' });
    const dir = projectHandoffDir(home, root);
    const { appendFileSync } = await import('node:fs');
    appendFileSync(join(dir, 'deliveries.jsonl'), `${JSON.stringify({ handoffId: record.id, via: 'prompt', at: new Date().toISOString() })}\n`);
    const { port, token } = await engine(home);
    expect((await postEvent(port, token, promptEvent(root))).status).toBe(204);
    expect(readFileSync(join(dir, 'deliveries.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1);
  });
});
