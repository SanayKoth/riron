/**
 * riron-hook: the program Claude Code runs as a hook. It forwards the hook's stdin JSON to
 * the local Riron engine and always exits 0 without writing to stdout (a non-zero exit or
 * stdout text could change Claude's behaviour).
 *
 * The one exception: for a UserPromptSubmit event, when the engine answers HTTP 200 with
 * JSON `{ "additionalContext": "<text>" }` (a finding the user explicitly accepted for delivery
 * with their next prompt), it prints exactly
 * `{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":<text>}}`
 * and exits 0. It never prints `decision`, never exits non-zero, and prints nothing for any other
 * event or answer (Stop and SubagentStop never get stdout). If the 1,000 ms deadline fires first,
 * nothing is printed.
 *
 * Self-contained on purpose: only `node:` built-ins, no relative imports, and only erasable
 * TypeScript syntax, so Node can run this file directly (type stripping) and tsc can emit it.
 */
import { appendFileSync, readFileSync, statSync, truncateSync } from 'node:fs';
import { request } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';

// These values are duplicated from src/home and src/server to keep this file self-contained;
// a test asserts they stay in sync.
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_LOG_BYTES = 1024 * 1024;
const DEADLINE_MS = 1000;
/** Claude Code replaces longer additionalContext with a file path; the engine stays well below. */
const MAX_CONTEXT_CHARS = 10000;
const MAX_ANSWER_BYTES = 64 * 1024;
const HOOK_PATH = '/hooks/claude';

// Hard deadline: whatever happens, we are gone after DEADLINE_MS. Deliberately not unref'd.
let logHome: string | undefined;
let eventName: string | undefined;
const deadline = setTimeout(() => {
  logError('deadline exceeded after ' + DEADLINE_MS + ' ms');
  process.exit(0);
}, DEADLINE_MS);
void deadline;

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Appends one line to hook-errors.log in the Riron home. Never throws. */
function logError(message: string): void {
  try {
    if (logHome === undefined) return;
    const file = join(logHome, 'hook-errors.log');
    try {
      if (statSync(file).size > MAX_LOG_BYTES) truncateSync(file, 0);
    } catch {
      /* no log yet */
    }
    const line = new Date().toISOString() + ' event=' + (eventName ?? '-') + ' ' + oneLine(message) + '\n';
    appendFileSync(file, line, { mode: 0o600 });
  } catch {
    /* stay silent: we must not fail, and must not print */
  }
}

function done(): never {
  process.exit(0);
}

function resolveHome(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--home' && argv[i + 1] !== undefined) return String(argv[i + 1]);
    if (arg !== undefined && arg.startsWith('--home=')) return arg.slice('--home='.length);
  }
  const fromEnv = process.env.RIRON_HOME;
  return fromEnv !== undefined && fromEnv !== '' ? fromEnv : join(homedir(), '.riron');
}

function parseEventName(body: Buffer): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body.toString('utf8'));
    if (typeof parsed === 'object' && parsed !== null) {
      const name = (parsed as Record<string, unknown>).hook_event_name;
      if (typeof name === 'string') return name;
    }
  } catch {
    /* not JSON: the engine will say so too */
  }
  return undefined;
}

/** Reads the engine's 200 answer to a UserPromptSubmit and prints the context, if it is valid. */
function readAnswer(res: IncomingMessage): void {
  const chunks: Buffer[] = [];
  let size = 0;
  res.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_ANSWER_BYTES) {
      logError('engine answer larger than ' + MAX_ANSWER_BYTES + ' bytes, ignored');
      done();
    }
    chunks.push(chunk);
  });
  res.on('error', (error) => {
    logError('cannot read the engine answer: ' + error.message);
    done();
  });
  res.on('end', () => {
    let text: unknown;
    try {
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      text = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>).additionalContext : undefined;
    } catch {
      logError('engine answered HTTP 200 with invalid JSON');
      done();
    }
    if (typeof text !== 'string' || text === '' || text.length > MAX_CONTEXT_CHARS) {
      logError('engine answered HTTP 200 without usable additionalContext');
      done();
    }
    const output = JSON.stringify({
      hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text },
    });
    process.stdout.write(output, () => done());
  });
}

function forward(home: string, body: Buffer): void {
  eventName = parseEventName(body);

  let port: number;
  let token: string;
  try {
    const info: unknown = JSON.parse(readFileSync(join(home, 'engine.json'), 'utf8'));
    const rawPort = typeof info === 'object' && info !== null ? (info as Record<string, unknown>).port : undefined;
    if (typeof rawPort !== 'number' || !Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
      throw new Error('engine.json has no valid port');
    }
    port = rawPort;
    token = readFileSync(join(home, 'token'), 'utf8').trim();
  } catch (error) {
    logError('cannot read engine.json/token: ' + (error instanceof Error ? error.message : String(error)));
    done();
  }

  const req = request(
    {
      host: '127.0.0.1',
      port,
      path: HOOK_PATH,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(body.length),
        'X-Riron-Token': token,
      },
    },
    (res) => {
      if (res.statusCode === 200 && eventName === 'UserPromptSubmit') {
        readAnswer(res);
        return;
      }
      if (res.statusCode !== 204) logError('engine answered HTTP ' + String(res.statusCode));
      done();
    },
  );
  req.on('error', (error) => {
    logError('request failed: ' + error.message);
    done();
  });
  req.end(body);
}

function main(): void {
  const home = resolveHome(process.argv.slice(2));
  logHome = home;

  const chunks: Buffer[] = [];
  let size = 0;
  process.stdin.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      logError('stdin larger than ' + MAX_BODY_BYTES + ' bytes, dropped');
      done();
    }
    chunks.push(chunk);
  });
  process.stdin.on('error', (error) => {
    logError('cannot read stdin: ' + error.message);
    done();
  });
  process.stdin.on('end', () => forward(home, Buffer.concat(chunks)));
}

process.on('uncaughtException', (error) => {
  logError('unexpected error: ' + (error instanceof Error ? error.message : String(error)));
  done();
});

try {
  main();
} catch (error) {
  logError('unexpected error: ' + (error instanceof Error ? error.message : String(error)));
  done();
}
