import { createHash } from 'node:crypto';

/**
 * Probe format v0. Probes are plain JSON data; the harness runs them. A probe can never name an
 * arbitrary program or URL: HTTP probes take a path on the run's own 127.0.0.1 origin, and CLI
 * probes name a `bin` declared in the project's package.json.
 */
export type HttpMethod = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export type HttpProbe = {
  /** Stable: derived from kind + method + path + a body hash. */
  id: string;
  kind: 'http';
  source: 'generated:route' | 'generated:page' | 'generated:notfound' | 'file';
  request: {
    method: HttpMethod;
    /** Starts with "/", no scheme, host or "//"; a query is allowed. Generated probes may hold ":name" segments. */
    path: string;
    headers?: Record<string, string>;
    body?: { json: unknown } | { text: string };
  };
  /** The ":name" segments of `path`, filled at run time. Only generated probes may have them. */
  params?: string[];
  /** Default 10000. */
  timeoutMs?: number;
};

export type CliProbe = {
  id: string;
  kind: 'cli';
  source: 'generated:bin' | 'file';
  /** `bin` must be a package.json "bin" name. */
  command: { bin: string; args: string[]; stdin?: string };
  /** Default 10000. */
  timeoutMs?: number;
};

export type Probe = HttpProbe | CliProbe;

export const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
export const MAX_PROBE_TIMEOUT_MS = 5 * 60_000;
export const MAX_PROBE_BODY_BYTES = 256 * 1024;

const HTTP_METHODS: readonly string[] = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];
const HTTP_SOURCES: readonly string[] = ['generated:route', 'generated:page', 'generated:notfound', 'file'];
const CLI_SOURCES: readonly string[] = ['generated:bin', 'file'];
const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'connection']);
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const PARAM_SEGMENT = /^:([A-Za-z_][A-Za-z0-9_]*)$/;

export class ProbeValidationError extends Error {
  override readonly name = 'ProbeValidationError';
}

function fail(where: string, message: string): never {
  throw new ProbeValidationError(`Invalid probe${where === '' ? '' : ` ${where}`}: ${message}`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkKeys(object: Record<string, unknown>, allowed: readonly string[], where: string, name: string): void {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) fail(where, `unknown field "${name === '' ? key : `${name}.${key}`}"`);
  }
}

/** The `:name` params of a probe path, in order. */
export function paramsOfPath(path: string): string[] {
  const out: string[] = [];
  for (const segment of path.split('?')[0]?.split('/') ?? []) {
    const match = PARAM_SEGMENT.exec(segment);
    if (match?.[1] !== undefined && !out.includes(match[1])) out.push(match[1]);
  }
  return out;
}

function checkPath(path: unknown, where: string): string {
  if (typeof path !== 'string' || path === '') fail(where, 'request.path must be a non-empty string');
  if (!path.startsWith('/')) fail(where, `request.path must start with "/" (got ${JSON.stringify(path)}); absolute URLs are not allowed`);
  if (path.startsWith('//')) fail(where, 'request.path must not start with "//"');
  if (/[\u0000- \u007f\\]/.test(path)) fail(where, 'request.path must not contain spaces, control characters or backslashes');
  if (path.includes('#')) fail(where, 'request.path must not contain a fragment');
  return path;
}

function byteLength(body: { json: unknown } | { text: string }): number {
  if ('text' in body) return Buffer.byteLength(body.text, 'utf8');
  const text = JSON.stringify(body.json);
  return text === undefined ? 0 : Buffer.byteLength(text, 'utf8');
}

function checkTimeout(value: unknown, where: string): void {
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > MAX_PROBE_TIMEOUT_MS) {
    fail(where, `timeoutMs must be a number between 1 and ${MAX_PROBE_TIMEOUT_MS}`);
  }
}

function validateHttp(input: Record<string, unknown>, where: string): HttpProbe {
  checkKeys(input, ['id', 'kind', 'source', 'request', 'params', 'timeoutMs'], where, '');
  if (typeof input.source !== 'string' || !HTTP_SOURCES.includes(input.source)) {
    fail(where, `source must be one of ${HTTP_SOURCES.join(', ')}`);
  }
  const request = input.request;
  if (!isPlainObject(request)) fail(where, 'request must be an object');
  checkKeys(request, ['method', 'path', 'headers', 'body'], where, 'request');
  if (typeof request.method !== 'string' || !HTTP_METHODS.includes(request.method)) {
    fail(where, `request.method must be one of ${HTTP_METHODS.join(', ')}`);
  }
  const path = checkPath(request.path, where);
  const method = request.method as HttpMethod;

  let headers: Record<string, string> | undefined;
  if (request.headers !== undefined) {
    if (!isPlainObject(request.headers)) fail(where, 'request.headers must be an object of strings');
    headers = {};
    for (const [name, value] of Object.entries(request.headers)) {
      if (!HEADER_NAME.test(name)) fail(where, `invalid header name ${JSON.stringify(name)}`);
      if (FORBIDDEN_HEADERS.has(name.toLowerCase())) fail(where, `header "${name}" is not allowed`);
      if (typeof value !== 'string' || /[\r\n]/.test(value)) fail(where, `header "${name}" must be a single-line string`);
      headers[name] = value;
    }
  }

  let body: HttpProbe['request']['body'];
  if (request.body !== undefined) {
    if (method === 'GET' || method === 'HEAD') fail(where, `a ${method} probe must not have a body`);
    const raw = request.body;
    if (!isPlainObject(raw)) fail(where, 'request.body must be { "json": ... } or { "text": "..." }');
    const keys = Object.keys(raw);
    if (keys.length !== 1 || (keys[0] !== 'json' && keys[0] !== 'text')) {
      fail(where, 'request.body must have exactly one field, "json" or "text"');
    }
    if ('text' in raw) {
      if (typeof raw.text !== 'string') fail(where, 'request.body.text must be a string');
      body = { text: raw.text };
    } else {
      body = { json: raw.json };
    }
    if (byteLength(body) > MAX_PROBE_BODY_BYTES) fail(where, `request.body is larger than ${MAX_PROBE_BODY_BYTES / 1024} KB`);
  }

  let params: string[] | undefined;
  if (input.params !== undefined) {
    if (!Array.isArray(input.params) || input.params.some((p) => typeof p !== 'string')) {
      fail(where, 'params must be an array of strings');
    }
    params = input.params as string[];
    const found = paramsOfPath(path);
    if (params.length !== found.length || params.some((p, i) => p !== found[i])) {
      fail(where, `params ${JSON.stringify(params)} do not match the ":name" segments of the path (${JSON.stringify(found)})`);
    }
  }
  checkTimeout(input.timeoutMs, where);

  const probe: HttpProbe = {
    id: input.id as string,
    kind: 'http',
    source: input.source as HttpProbe['source'],
    request: { method, path, ...(headers === undefined ? {} : { headers }), ...(body === undefined ? {} : { body }) },
    ...(params === undefined || params.length === 0 ? {} : { params }),
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs as number }),
  };
  return probe;
}

function validateCli(input: Record<string, unknown>, where: string): CliProbe {
  checkKeys(input, ['id', 'kind', 'source', 'command', 'timeoutMs'], where, '');
  if (typeof input.source !== 'string' || !CLI_SOURCES.includes(input.source)) {
    fail(where, `source must be one of ${CLI_SOURCES.join(', ')}`);
  }
  const command = input.command;
  if (!isPlainObject(command)) fail(where, 'command must be an object');
  checkKeys(command, ['bin', 'args', 'stdin'], where, 'command');
  if (typeof command.bin !== 'string' || command.bin === '' || /[\u0000/\\]/.test(command.bin)) {
    fail(where, 'command.bin must be a package.json "bin" name (no path separators)');
  }
  if (!Array.isArray(command.args) || command.args.some((arg) => typeof arg !== 'string')) {
    fail(where, 'command.args must be an array of strings');
  }
  if (command.stdin !== undefined) {
    if (typeof command.stdin !== 'string') fail(where, 'command.stdin must be a string');
    if (Buffer.byteLength(command.stdin, 'utf8') > MAX_PROBE_BODY_BYTES) fail(where, `command.stdin is larger than ${MAX_PROBE_BODY_BYTES / 1024} KB`);
  }
  checkTimeout(input.timeoutMs, where);
  return {
    id: input.id as string,
    kind: 'cli',
    source: input.source as CliProbe['source'],
    command: {
      bin: command.bin,
      args: [...(command.args as string[])],
      ...(command.stdin === undefined ? {} : { stdin: command.stdin }),
    },
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs as number }),
  };
}

/** Returns the value typed as a Probe, or throws a ProbeValidationError. Unknown fields are rejected. */
export function validateProbe(input: unknown, index?: number): Probe {
  const where = index === undefined ? '' : `#${index}`;
  if (!isPlainObject(input)) fail(where, 'expected a JSON object');
  if (typeof input.id !== 'string' || input.id === '') fail(where, 'id must be a non-empty string');
  const named = `${where === '' ? '' : `${where} `}"${input.id}"`;
  if (input.kind === 'http') return validateHttp(input, named);
  if (input.kind === 'cli') return validateCli(input, named);
  return fail(named, 'kind must be "http" or "cli"');
}

/**
 * Validates a probes file: an array of probes with unique ids, concrete paths (no params) and
 * source "file".
 */
export function validateProbeFile(input: unknown): Probe[] {
  if (!Array.isArray(input)) fail('', 'a probes file must be a JSON array of probes');
  const seen = new Set<string>();
  return input.map((item, index) => {
    const probe = validateProbe(item, index);
    if (seen.has(probe.id)) fail(`#${index}`, `duplicate id "${probe.id}"`);
    seen.add(probe.id);
    if (probe.source !== 'file') fail(`#${index} "${probe.id}"`, 'a probe in a file must have source "file"');
    if (probe.kind === 'http') {
      if (probe.params !== undefined || paramsOfPath(probe.request.path).length > 0) {
        fail(`#${index} "${probe.id}"`, 'a probe in a file must have a concrete path, without ":name" params');
      }
    }
    return probe;
  });
}

function hash8(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 8);
}

/** Stable id of an HTTP probe: kind, method, path and a hash of the body. */
export function httpProbeId(method: string, path: string, body?: { json: unknown } | { text: string }): string {
  return `http:${method}:${path}:${hash8(body === undefined ? '' : (JSON.stringify(body) ?? ''))}`;
}

/** Stable id of a CLI probe: kind, bin and a hash of the arguments and stdin. */
export function cliProbeId(bin: string, args: readonly string[], stdin?: string): string {
  return `cli:${bin}:${hash8(JSON.stringify([args, stdin ?? null]))}`;
}

/** A short human label: "GET /todos" or "mybin --help". */
export function describeProbe(probe: Probe): string {
  return probe.kind === 'http'
    ? `${probe.request.method} ${probe.request.path}`
    : [probe.command.bin, ...probe.command.args].join(' ');
}
