'use strict';

// Shared helpers for the todo-api tests (this file holds no tests itself).
const { spawn } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const SEED_PATH = path.join(ROOT, 'data', 'seed.json');

// The expected seed data, read straight from disk.
function readSeed() {
  return JSON.parse(fs.readFileSync(SEED_PATH, 'utf8'));
}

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Starts server.js as a child process on an ephemeral port and waits (at most 5 s) until /health answers.
async function startServer() {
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
async function withServer(fn) {
  const server = await startServer();
  try {
    return await fn(server);
  } finally {
    await server.stop();
  }
}

// Loads a brand new copy of a module from lib/ (so module-level state starts from scratch).
function freshModule(name, env = {}) {
  const file = require.resolve(path.join(ROOT, 'lib', name));
  const saved = {};
  for (const key of Object.keys(env)) {
    saved[key] = process.env[key];
    if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key];
  }
  delete require.cache[file];
  try {
    return require(file);
  } finally {
    for (const key of Object.keys(env)) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
    delete require.cache[file];
  }
}

module.exports = { readSeed, startServer, withServer, freshModule, sleep, ROOT };
