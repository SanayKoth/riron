import { describe, expect, it } from 'vitest';
import { startErrorLine } from '../../src/probe/differential.js';
import { firstErrorLine } from '../../src/probe/run.js';

describe('firstErrorLine', () => {
  it('returns the Error line of an Express stack', () => {
    const lines = [
      'GET /boom',
      'Error: planted regression',
      '    at /run/app/server.js:12:9',
      '    at Layer.handle [as handle_request] (/run/app/node_modules/express/lib/router/layer.js:95:5)',
    ];
    expect(firstErrorLine(lines)).toBe('Error: planted regression');
  });

  it('recognizes TypeError, custom names, Uncaught and Node coded errors', () => {
    expect(firstErrorLine(['  TypeError: x is not a function', '    at a (b.js:1:1)'])).toBe('  TypeError: x is not a function');
    expect(firstErrorLine(['info', 'MyAppError: nope'])).toBe('MyAppError: nope');
    expect(firstErrorLine(['ValidationException: bad input'])).toBe('ValidationException: bad input');
    expect(firstErrorLine(['Uncaught RangeError: too big'])).toBe('Uncaught RangeError: too big');
    expect(firstErrorLine(['Error [ERR_HTTP_HEADERS_SENT]: Cannot set headers after they are sent', '    at ServerResponse.setHeader'])).toBe(
      'Error [ERR_HTTP_HEADERS_SENT]: Cannot set headers after they are sent',
    );
  });

  it('takes the first matching line, not a later one', () => {
    expect(firstErrorLine(['Error: first', 'TypeError: second'])).toBe('Error: first');
  });

  it('falls back to the line before the first stack frame, when it is not blank', () => {
    expect(firstErrorLine(['starting', 'database refused the connection', '    at connect (db.js:3:1)'])).toBe('database refused the connection');
    expect(firstErrorLine(['starting', '', '    at connect (db.js:3:1)'])).toBeUndefined();
    expect(firstErrorLine(['    at connect (db.js:3:1)'])).toBeUndefined();
  });

  it('returns undefined with no error line and no stack frame', () => {
    expect(firstErrorLine([])).toBeUndefined();
    expect(firstErrorLine(['listening on 3000', 'error: lowercase is not an error line', 'GET /x 200'])).toBeUndefined();
  });

  it('cuts a long line to 500 characters', () => {
    const line = `Error: ${'x'.repeat(2000)}`;
    expect(firstErrorLine([line])).toBe(line.slice(0, 500));
    expect(firstErrorLine(['ok', `${'y'.repeat(900)}`, '    at f (a.js:1:1)'])).toHaveLength(500);
  });
});

describe('startErrorLine (evidence of a new version that fails to start)', () => {
  it('carries firstErrorLine when the start log has an error line', () => {
    const logTail = "/run/app/server.js:1\nthrow new Error('planted crash');\n^\n\nError: planted crash\n    at Object.<anonymous> (/run/app/server.js:1:7)\n";
    expect(startErrorLine(logTail)).toEqual({ firstErrorLine: 'Error: planted crash' });
  });

  it('carries nothing when there is no error line, or no log', () => {
    expect(startErrorLine('booting\nlistening\n')).toEqual({});
    expect(startErrorLine('')).toEqual({});
    expect(startErrorLine(undefined)).toEqual({});
  });
});
