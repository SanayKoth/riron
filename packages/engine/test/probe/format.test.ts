import { describe, expect, it } from 'vitest';
import { ProbeValidationError, validateProbe, validateProbeFile } from '../../src/probe/format.js';

const http = (overrides: Record<string, unknown> = {}, request: Record<string, unknown> = {}) => ({
  id: 'p1',
  kind: 'http',
  source: 'file',
  request: { method: 'GET', path: '/todos', ...request },
  ...overrides,
});
const cli = (overrides: Record<string, unknown> = {}, command: Record<string, unknown> = {}) => ({
  id: 'c1',
  kind: 'cli',
  source: 'file',
  command: { bin: 'tool', args: ['--help'], ...command },
  ...overrides,
});

describe('validateProbe', () => {
  it('accepts good HTTP and CLI probes', () => {
    expect(validateProbe(http())).toMatchObject({ kind: 'http', request: { method: 'GET', path: '/todos' } });
    expect(
      validateProbe(http({ timeoutMs: 500 }, { method: 'POST', path: '/x?y=1', headers: { 'x-a': 'b' }, body: { json: { a: 1 } } })),
    ).toMatchObject({ timeoutMs: 500, request: { method: 'POST', body: { json: { a: 1 } } } });
    expect(validateProbe(http({}, { method: 'PUT', body: { text: 'hello' } }))).toBeDefined();
    expect(validateProbe(cli({}, { stdin: 'in' }))).toMatchObject({ kind: 'cli', command: { bin: 'tool', args: ['--help'], stdin: 'in' } });
    expect(validateProbe(http({ source: 'generated:route', params: ['id'] }, { path: '/todos/:id' }))).toMatchObject({ params: ['id'] });
  });

  const bad: [string, unknown, RegExp][] = [
    ['an unknown field', { ...http(), extra: 1 }, /unknown field "extra"/],
    ['an unknown request field', http({}, { cookie: 'a' }), /unknown field "request.cookie"/],
    ['an unknown command field', cli({}, { shell: 'sh' }), /unknown field "command.shell"/],
    ['an absolute URL', http({}, { path: 'http://evil.example/x' }), /must start with "\/"/],
    ['an absolute URL with a scheme-relative start', http({}, { path: '//evil.example/x' }), /must not start with "\/\/"/],
    ['a path that does not start with a slash', http({}, { path: 'todos' }), /must start with "\/"/],
    ['a path with a space', http({}, { path: '/a b' }), /spaces/],
    ['a path with a backslash', http({}, { path: '/a\\b' }), /backslashes/],
    ['a Host header', http({}, { headers: { Host: 'evil' } }), /"Host" is not allowed/],
    ['a content-length header', http({}, { method: 'POST', headers: { 'content-length': '3' } }), /not allowed/],
    ['a transfer-encoding header', http({}, { headers: { 'Transfer-Encoding': 'chunked' } }), /not allowed/],
    ['a connection header', http({}, { headers: { connection: 'close' } }), /not allowed/],
    ['a non-string header value', http({}, { headers: { a: 1 } }), /single-line string/],
    ['a body on GET', http({}, { body: { json: {} } }), /GET probe must not have a body/],
    ['a body on HEAD', http({}, { method: 'HEAD', body: { text: 'x' } }), /HEAD probe must not have a body/],
    ['a body over 256 KB', http({}, { method: 'POST', body: { text: 'x'.repeat(256 * 1024 + 1) } }), /larger than 256 KB/],
    ['a body with both json and text', http({}, { method: 'POST', body: { json: 1, text: 'x' } }), /exactly one field/],
    ['an unknown method', http({}, { method: 'TRACE' }), /method must be one of/],
    ['a non-string arg', cli({}, { args: ['a', 1] }), /array of strings/],
    ['a bin with a path', cli({}, { bin: './tool' }), /no path separators/],
    ['an empty id', http({ id: '' }), /id must be a non-empty string/],
    ['an unknown kind', { id: 'x', kind: 'browser' }, /kind must be/],
    ['a source from the wrong kind', http({ source: 'generated:bin' }), /source must be one of/],
    ['params that do not match the path', http({ params: ['id'] }, { path: '/todos' }), /do not match/],
    ['a timeout that is not positive', http({ timeoutMs: 0 }), /timeoutMs/],
    ['a non-object', 'GET /x', /expected a JSON object/],
  ];
  it.each(bad)('rejects %s', (_name, input, message) => {
    expect(() => validateProbe(input)).toThrow(ProbeValidationError);
    expect(() => validateProbe(input)).toThrow(message);
  });
});

describe('validateProbeFile', () => {
  it('accepts an array of probes with unique ids', () => {
    expect(validateProbeFile([http({ id: 'a' }), cli({ id: 'b' })])).toHaveLength(2);
  });

  it('rejects duplicate ids, non-arrays, params and generated sources', () => {
    expect(() => validateProbeFile([http({ id: 'a' }), cli({ id: 'a' })])).toThrow(/duplicate id "a"/);
    expect(() => validateProbeFile({})).toThrow(/JSON array/);
    expect(() => validateProbeFile([http({ params: ['id'] }, { path: '/todos/:id' })])).toThrow(/concrete path/);
    expect(() => validateProbeFile([http({}, { path: '/todos/:id' })])).toThrow(/concrete path/);
    expect(() => validateProbeFile([http({ source: 'generated:route' })])).toThrow(/source "file"/);
  });
});
