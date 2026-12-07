'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { freshModule } = require('./helpers');

function fakeRes() {
  const res = new EventEmitter();
  res.statusCode = undefined;
  res.body = undefined;
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (payload) => { res.body = payload; return res; };
  return res;
}

// Replaces console.log / console.error while fn runs and returns what was printed.
function captureConsole(fn) {
  const logs = [];
  const errors = [];
  const origLog = console.log;
  const origError = console.error;
  console.log = (...args) => logs.push(args.join(' '));
  console.error = (...args) => errors.push(args.join(' '));
  try {
    fn();
  } finally {
    console.log = origLog;
    console.error = origError;
  }
  return { logs, errors };
}

// config uses port 3000 and host 127.0.0.1 when PORT and HOST are not set
test('config defaults to port 3000 on 127.0.0.1', () => {
  const config = freshModule('config.js', { PORT: undefined, HOST: undefined });
  assert.deepEqual({ ...config }, { port: 3000, host: '127.0.0.1' });
});

// config takes the port from PORT and the host from HOST
test('config reads PORT and HOST from the environment', () => {
  const config = freshModule('config.js', { PORT: '8081', HOST: '0.0.0.0' });
  assert.equal(config.port, 8081);
  assert.equal(config.host, '0.0.0.0');
});

// config falls back to port 3000 when PORT is not a positive number
test('config ignores an invalid PORT', () => {
  for (const value of ['abc', '', '-5']) {
    assert.equal(freshModule('config.js', { PORT: value }).port, 3000, `PORT=${JSON.stringify(value)}`);
  }
});

// the error handler passes a 4xx status and message through as JSON
test('errorHandler returns client errors with their status and message', () => {
  const { errorHandler } = freshModule('errors.js');
  const res = fakeRes();
  const err = Object.assign(new Error('bad input'), { status: 400 });
  errorHandler(err, {}, res, () => {});
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.body, { error: 'bad input' });
});

// the error handler hides the message of server errors, answers 500 and logs the error
test('errorHandler answers 500 "internal error" for server errors and logs them', () => {
  const { errorHandler } = freshModule('errors.js');
  const res = fakeRes();
  const { errors } = captureConsole(() => {
    errorHandler(new Error('secret details'), {}, res, () => {});
  });
  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.body, { error: 'internal error' });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /secret details/);
});

// the error handler treats an error status outside 400-599 as a 500
test('errorHandler treats invalid status codes as 500', () => {
  const { errorHandler } = freshModule('errors.js');
  for (const status of [200, 302, 399, 600, '404', 4.5, undefined]) {
    const res = fakeRes();
    captureConsole(() => errorHandler(Object.assign(new Error('x'), { status }), {}, res, () => {}));
    assert.equal(res.statusCode, 500, `status ${String(status)}`);
    assert.deepEqual(res.body, { error: 'internal error' });
  }
});

// a 5xx status set on the error keeps that status but still hides the message
test('errorHandler keeps a 5xx status but hides its message', () => {
  const { errorHandler } = freshModule('errors.js');
  const res = fakeRes();
  captureConsole(() => errorHandler(Object.assign(new Error('db down'), { status: 503 }), {}, res, () => {}));
  assert.equal(res.statusCode, 503);
  assert.deepEqual(res.body, { error: 'internal error' });
});

// the request logger writes one line (method, URL, status, time) when the response finishes, and calls next
test('requestLogger logs one line per finished request', () => {
  const { requestLogger } = freshModule('logger.js');
  const req = { method: 'GET', originalUrl: '/todos?x=1' };
  const res = fakeRes();
  res.statusCode = 200;
  let nextCalled = 0;
  const { logs } = captureConsole(() => {
    requestLogger(req, res, () => { nextCalled += 1; });
    assert.equal(nextCalled, 1);
    assert.equal(res.listenerCount('finish'), 1);
    res.emit('finish');
  });
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^GET \/todos\?x=1 200 \d+ms$/);
});

// the request logger prints nothing until the response has finished
test('requestLogger does not log before the response finishes', () => {
  const { requestLogger } = freshModule('logger.js');
  const res = fakeRes();
  const { logs } = captureConsole(() => requestLogger({ method: 'GET', originalUrl: '/' }, res, () => {}));
  assert.deepEqual(logs, []);
});
