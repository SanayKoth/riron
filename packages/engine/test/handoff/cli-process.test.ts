import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createRepo, makeTempDir } from '../helpers/git.js';
import { makeReport, writeInspectionFile } from '../helpers/handoff.js';

const engineDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function runCli(args: string[], home: string, cwd: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli/handoff.ts', ...args], {
    cwd: engineDir,
    env: { PATH: process.env.PATH, RIRON_HOME: home, INIT_CWD: cwd },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
  child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, stdout, stderr })));
}

describe('handoff CLI (real process)', () => {
  it('without a terminal needs --yes; with it accepts, lists, shows and withdraws', async () => {
    const home = makeTempDir();
    const root = createRepo();
    writeInspectionFile(home, root, makeReport());

    const refused = await runCli(['accept', root, '--finding', '1', '--via', 'prompt'], home, root);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain('pass --yes');

    const accepted = await runCli(['accept', root, '--finding', '1', '--via', 'prompt', '--yes'], home, root);
    expect(accepted.code).toBe(0);
    const id = /accepted (h-[0-9a-f]{8}) \(via prompt\)/.exec(accepted.stdout)?.[1];
    expect(id).toBeDefined();
    expect(accepted.stdout).toContain('Riron finding ' + id + ' (suspected, not confirmed)');

    const listed = await runCli(['list', root], home, root);
    expect(listed.stdout).toContain(`${id}  prompt  accepted`);
    expect((await runCli(['show', id!], home, root)).stdout).toContain('"state": "accepted"');
    expect((await runCli(['withdraw', id!], home, root)).stdout).toContain(`withdrawn ${id}`);
    expect((await runCli(['list', root], home, root)).stdout).toContain(`${id}  prompt  withdrawn`);
  });
});
