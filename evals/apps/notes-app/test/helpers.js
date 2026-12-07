// Shared helpers for the notes-app tests (this file holds no tests itself).
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CLI = path.join(ROOT, 'bin', 'notes.js');

// The expected seed notes, read straight from disk.
export function readSeed() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'notes.json'), 'utf8'));
}

export function readVersion() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Asks the OS for a free ephemeral port on 127.0.0.1.
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

// Starts server.js as a child process on an ephemeral port and waits (at most 5 s) until /health answers.
export async function startServer() {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    const port = await freePort();
    const child = spawn(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60000,
      killSignal: 'SIGKILL',
    });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    const exited = new Promise((resolve) => child.once('close', resolve));
    const baseUrl = `http://127.0.0.1:${port}`;

    const stop = async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
        await exited;
        clearTimeout(timer);
      } else {
        await exited;
      }
    };

    const deadline = Date.now() + 5000;
    let ready = false;
    while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
      try {
        const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(500) });
        await res.arrayBuffer();
        if (res.ok) { ready = true; break; }
      } catch (err) {
        lastError = err;
      }
      await sleep(25);
    }
    if (!ready) {
      await stop();
      lastError = new Error(`server did not become ready (attempt ${attempt + 1}): ${output}`);
      continue;
    }

    // Sends a request and returns { status, headers, text, body } where body is parsed JSON when possible.
    const request = async (method, urlPath, payload, options = {}) => {
      const init = { method, signal: AbortSignal.timeout(3000), headers: {} };
      if (options.raw !== undefined) {
        init.body = options.raw;
        init.headers['content-type'] = 'application/json';
      } else if (payload !== undefined) {
        init.body = JSON.stringify(payload);
        init.headers['content-type'] = 'application/json';
      }
      const res = await fetch(baseUrl + urlPath, init);
      const text = await res.text();
      let body;
      try { body = text === '' ? undefined : JSON.parse(text); } catch { body = undefined; }
      return { status: res.status, headers: res.headers, text, body };
    };

    return { baseUrl, port, stop, request, output: () => output };
  }
  throw lastError;
}

// Runs fn against a fresh server and always stops it afterwards.
export async function withServer(fn) {
  const server = await startServer();
  try {
    return await fn(server);
  } finally {
    await server.stop();
  }
}

// Runs the notes command line tool with a 5 s timeout (the child is killed on timeout, stdin is closed).
export function runCli(args, { timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.once('error', (err) => { clearTimeout(timer); reject(err); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error(`notes ${args.join(' ')} timed out; stdout=${stdout} stderr=${stderr}`));
      else resolve({ code, signal, stdout, stderr });
    });
  });
}

let counter = 0;
// Loads a brand new copy of lib/store.js so its in-memory state starts from the seed data.
export function freshStore() {
  counter += 1;
  return import(`../lib/store.js?fresh=${counter}`);
}
