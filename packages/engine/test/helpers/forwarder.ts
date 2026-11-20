import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const HOOK_SCRIPT = fileURLToPath(new URL('../../src/hook/riron-hook.ts', import.meta.url));

export interface ForwarderRun {
  code: number | null;
  stdout: string;
  stderr: string;
  elapsedMs: number;
}

/** Runs the real forwarder as a child process: `node --no-warnings riron-hook.ts --home <home>`. */
export function runForwarder(home: string, stdin: string | Buffer): Promise<ForwarderRun> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const env = { ...process.env };
    delete env.RIRON_HOME;
    const child = spawn(process.execPath, ['--no-warnings', HOOK_SCRIPT, '--home', home], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr, elapsedMs: Date.now() - started }));
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
  });
}
