import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { captureSnapshot, disposeSnapshot, exportSnapshot, isSecretPath, startApp } from '../../src/index.js';
import { commitAll, createRepo, makeTempDir, writeRepoFile } from '../helpers/git.js';
import { allFiles } from '../helpers/gitdir.js';
import { FAKE_MODULE_FILES, SECRET_BASE_ENV, track } from '../helpers/run.js';

/** Prints the environment and whether a .env exists next to the app. */
const SERVER_JS = `
const http = require('http');
const fs = require('fs');
http.createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ env: process.env, hasDotEnv: fs.existsSync('.env'), hasNestedDotEnv: fs.existsSync('config/.env.production') }));
}).listen(Number(process.env.PORT), '127.0.0.1');
`;

describe('secrets and the run copy', () => {
  it('8. the app sees STRIPE_KEY only as the fake from .env.example; no secret file exists in the run copy', async () => {
    const repo = createRepo();
    writeRepoFile(repo, '.gitignore', 'node_modules/\n'); // nothing ignores the secret files
    writeRepoFile(repo, 'package.json', '{"name":"app"}');
    writeRepoFile(repo, 'server.js', SERVER_JS);
    writeRepoFile(repo, '.env.example', 'STRIPE_KEY=\n');
    commitAll(repo, 'init');
    writeRepoFile(repo, '.env', 'STRIPE_KEY=sk_live_REALSECRET\n');
    writeRepoFile(repo, '.env.local', 'STRIPE_KEY=sk_live_REALSECRET\n');
    writeRepoFile(repo, 'config/.env.production', 'STRIPE_KEY=sk_live_REALSECRET\n');
    for (const [rel, content] of Object.entries(FAKE_MODULE_FILES)) writeRepoFile(repo, rel, content);

    const home = makeTempDir('riron-home-');
    const exportDir = join(makeTempDir('riron-export-'), 'out');
    const snapshot = await captureSnapshot(repo, { objectRoot: makeTempDir('riron-objects-') });
    try {
      await exportSnapshot(snapshot, exportDir);
    } finally {
      await disposeSnapshot(snapshot);
    }
    expect(snapshot.warnings.some((w) => w.startsWith('secret files not snapshotted: '))).toBe(true);

    const handle = track(
      await startApp({
        home,
        exportDir,
        projectRoot: repo,
        recipe: { command: [process.execPath, 'server.js'], ready: { kind: 'http' } },
        baseEnv: SECRET_BASE_ENV,
      }),
    );
    expect(handle.result.status).toBe('ready');
    const body = await (await fetch(handle.result.url as string)).text();
    const seen = JSON.parse(body) as { env: Record<string, string>; hasDotEnv: boolean; hasNestedDotEnv: boolean };
    expect(seen.env.STRIPE_KEY).toBe('riron-fake-stripe_key');
    expect(body).not.toContain('REALSECRET');
    expect(seen.hasDotEnv).toBe(false);
    expect(seen.hasNestedDotEnv).toBe(false);

    // The run copy: no secret path outside node_modules, no byte of the secret anywhere in it.
    const copy = allFiles(handle.appRoot).filter((file) => !file.startsWith('node_modules/'));
    expect(copy).toContain('server.js');
    expect(copy.filter(isSecretPath)).toEqual([]);
    for (const file of copy) expect(readFileSync(join(handle.appRoot, file), 'utf8')).not.toContain('REALSECRET');
  });
});
