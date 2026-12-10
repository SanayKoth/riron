/**
 * A small, strictly fail-closed reader for the subset of YAML that pnpm writes in `pnpm-lock.yaml`
 * and `node_modules/.pnpm/lock.yaml` (lockfileVersion 9.0), and the semantic comparison of the two.
 *
 * Understood: block mappings, block sequences of scalars, plain and quoted scalars, flow mappings and
 * flow sequences on one line, the `---` document separator. Everything else throws
 * `UnsupportedLockfile` (anchors, aliases, tags, block scalars, complex keys, comments, tabs,
 * multi-line flow or quoted text, duplicate keys, odd indentation, unknown top-level keys, any
 * other lockfileVersion). Callers turn the exception into `could-not-verify`, never into "matches".
 */

export class UnsupportedLockfile extends Error {
  override readonly name = 'UnsupportedLockfile';
}

export const SUPPORTED_LOCKFILE_VERSION = '9.0';
export const LOCKFILE_UNREADABLE = 'the pnpm lockfile uses a construct Riron cannot read';

type Yaml = string | Yaml[] | Map<string, Yaml>;
interface Line {
  indent: number;
  text: string;
  no: number;
}

const fail = (no: number, message: string): never => {
  throw new UnsupportedLockfile(`${LOCKFILE_UNREADABLE} (line ${no}: ${message})`);
};

/** A plain scalar. Indicator characters at the start, comments and `: ` inside are not understood. */
function plain(raw: string, no: number): string {
  const text = raw.trim();
  if (text === '' || /^[!&*|>%@`#?[\]{},]/.test(text) || /^[-:](?: |$)/.test(text) || / #/.test(text) || /:(?: |$)/.test(text)) {
    return fail(no, `cannot read "${text.slice(0, 30)}"`);
  }
  return text;
}

/** A quoted scalar starting at `at`. Returns the text and the index after the closing quote. */
function quoted(s: string, at: number, no: number): [string, number] {
  const quote = s[at];
  let out = '';
  for (let i = at + 1; i < s.length; i += 1) {
    const ch = s[i] as string;
    if (quote === '"' && ch === '\\') return fail(no, 'escape sequences are not read');
    if (ch !== quote) {
      out += ch;
    } else if (quote === "'" && s[i + 1] === "'") {
      out += "'";
      i += 1;
    } else {
      return [out, i + 1];
    }
  }
  return fail(no, 'unterminated quote');
}

/** A flow value (`{...}`, `[...]` or a scalar) at `pos.i`, all on one line. */
function flow(s: string, pos: { i: number }, no: number, asKey = false): Yaml {
  const skip = (): void => {
    while (s[pos.i] === ' ') pos.i += 1;
  };
  skip();
  const ch = s[pos.i];
  if (ch === '{' || ch === '[') {
    const close = ch === '{' ? '}' : ']';
    const map = new Map<string, Yaml>();
    const list: Yaml[] = [];
    pos.i += 1;
    skip();
    while (s[pos.i] !== close) {
      if (pos.i >= s.length) return fail(no, 'unterminated flow collection');
      if (ch === '{') {
        const key = flow(s, pos, no, true);
        skip();
        if (typeof key !== 'string' || s[pos.i] !== ':') return fail(no, 'a flow mapping entry without a value');
        pos.i += 1;
        if (map.has(key)) return fail(no, `duplicate key "${key}"`);
        map.set(key, flow(s, pos, no));
      } else {
        list.push(flow(s, pos, no));
      }
      skip();
      if (s[pos.i] === ',') pos.i += 1;
      else if (s[pos.i] !== close) return fail(no, 'unexpected text in a flow collection');
      skip();
    }
    pos.i += 1;
    return ch === '{' ? map : list;
  }
  if (ch === "'" || ch === '"') {
    const [text, end] = quoted(s, pos.i, no);
    pos.i = end;
    return text;
  }
  let end = pos.i;
  while (end < s.length && !',[]{}'.includes(s[end] as string) && !(asKey && s[end] === ':' && s[end + 1] === ' ')) end += 1;
  const text = plain(s.slice(pos.i, end), no);
  pos.i = end;
  return text;
}

/** The part of a line after `key:`, or a sequence item: a flow collection, a quoted scalar or a plain scalar. */
function inline(rest: string, no: number): Yaml {
  const pos = { i: 0 };
  const value = flow(rest, pos, no);
  if (rest.slice(pos.i).trim() !== '') return fail(no, 'text after a value');
  return value;
}

interface Cursor {
  lines: Line[];
  i: number;
}
const isItem = (text: string): boolean => /^-(?: |$)/.test(text);

function splitKey(line: Line): [string, string] {
  const { text, no } = line;
  if (text[0] === "'" || text[0] === '"') {
    const [key, end] = quoted(text, 0, no);
    if (text[end] !== ':' || (text[end + 1] !== undefined && text[end + 1] !== ' ')) return fail(no, 'a quoted key must be followed by ":"');
    return [key, text.slice(end + 1).trim()];
  }
  const colon = text.search(/:(?: |$)/);
  if (colon < 0) return fail(no, 'not a "key: value" line');
  return [plain(text.slice(0, colon), no), text.slice(colon + 1).trim()];
}

function block(c: Cursor, indent: number): Yaml {
  const first = c.lines[c.i] as Line;
  return isItem(first.text) ? sequence(c, indent) : mapping(c, indent);
}

function sequence(c: Cursor, indent: number): Yaml[] {
  const items: Yaml[] = [];
  for (let line = c.lines[c.i]; line !== undefined && line.indent >= indent; line = c.lines[c.i]) {
    if (line.indent > indent || !isItem(line.text)) return fail(line.no, 'unexpected indentation in a sequence');
    items.push(inline(line.text.slice(1).trim(), line.no));
    c.i += 1;
  }
  return items;
}

function mapping(c: Cursor, indent: number): Map<string, Yaml> {
  const map = new Map<string, Yaml>();
  for (let line = c.lines[c.i]; line !== undefined && line.indent >= indent; line = c.lines[c.i]) {
    if (line.indent > indent) return fail(line.no, 'unexpected indentation');
    if (isItem(line.text)) return fail(line.no, 'a sequence item where a key is expected');
    const [key, rest] = splitKey(line);
    if (map.has(key)) return fail(line.no, `duplicate key "${key}"`);
    c.i += 1;
    if (rest !== '') {
      map.set(key, inline(rest, line.no));
    } else {
      const next = c.lines[c.i];
      if (next === undefined || next.indent <= indent) return fail(line.no, `"${key}" has no value`);
      map.set(key, block(c, next.indent));
    }
  }
  return map;
}

/** The documents of a lockfile (split on `---`), each a mapping. Throws UnsupportedLockfile. */
export function parseDocuments(text: string): Map<string, Yaml>[] {
  const segments: Line[][] = [[]];
  let started = false;
  for (const [index, raw] of text.split('\n').entries()) {
    if (/[\t\r]/.test(raw)) fail(index + 1, 'tabs and carriage returns are not read');
    if (raw === '---') {
      if (started || segments[0]?.length !== 0) segments.push([]);
      started = true;
      continue;
    }
    const trimmed = raw.trimEnd();
    if (trimmed === '') continue;
    const indent = trimmed.length - trimmed.trimStart().length;
    (segments.at(-1) as Line[]).push({ indent, text: trimmed.slice(indent), no: index + 1 });
  }
  return segments.map((lines) => {
    if (lines.length === 0) return fail(0, 'an empty document');
    if ((lines[0] as Line).indent !== 0) return fail((lines[0] as Line).no, 'unexpected indentation');
    const cursor: Cursor = { lines, i: 0 };
    const root = block(cursor, 0);
    if (!(root instanceof Map) || cursor.i < lines.length) return fail((lines[cursor.i] as Line | undefined)?.no ?? 0, 'not a mapping');
    return root;
  });
}

// ---- the lockfile model ----

export interface PnpmDep {
  specifier: string;
  version: string;
}
export interface PnpmLock {
  settings: string;
  /** importer path -> `<section>/<name>` -> dependency */
  importers: Map<string, Map<string, PnpmDep>>;
  /** package key -> its resolution (integrity, tarball, ...) as one string */
  packages: Map<string, string>;
  snapshots: Set<string>;
}

const DEP_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies'];
const TOP_KEYS = ['importers', 'lockfileVersion', 'packages', 'settings', 'snapshots'];
const sameKeys = (a: Iterable<string>, b: readonly string[]): boolean => [...a].sort().join('\0') === [...b].sort().join('\0');
const mapOf = (value: Yaml | undefined, what: string): Map<string, Yaml> => (value instanceof Map ? value : fail(0, `${what} is not a mapping`));
const scalar = (value: Yaml | undefined, what: string): string => (typeof value === 'string' ? value : fail(0, `${what} is not a scalar`));
const canonical = (value: Yaml): string => (typeof value === 'string' ? JSON.stringify(value) : Array.isArray(value) ? `[${value.map(canonical).join(',')}]` : `{${[...value].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`);

/** pnpm 12 puts pnpm's own version in a first document: only `.`, holding only configDependencies and packageManagerDependencies. */
function isEnvironment(doc: Map<string, Yaml>): boolean {
  if (!sameKeys(doc.keys(), ['importers', 'lockfileVersion', 'packages', 'snapshots'])) return false;
  const importers = doc.get('importers');
  const root = importers instanceof Map && importers.size === 1 ? importers.get('.') : undefined;
  return root instanceof Map && root.size > 0 && [...root.keys()].every((key) => key === 'configDependencies' || key === 'packageManagerDependencies');
}

/** Reads a pnpm lockfile (one or two documents). Throws UnsupportedLockfile for anything it does not fully understand. */
export function readPnpmLock(text: string): PnpmLock {
  const docs = parseDocuments(text);
  for (const doc of docs) {
    if (doc.get('lockfileVersion') !== SUPPORTED_LOCKFILE_VERSION) fail(0, `lockfileVersion ${canonical(doc.get('lockfileVersion') ?? 'none')} is not the tested ${SUPPORTED_LOCKFILE_VERSION}`);
  }
  const dependencyDocs = docs.filter((doc) => !isEnvironment(doc));
  if (docs.length > 2 || dependencyDocs.length !== 1 || docs.length - dependencyDocs.length > 1) fail(0, 'the documents are not one environment document and one dependency document');
  const doc = dependencyDocs[0] as Map<string, Yaml>;
  if (!sameKeys(doc.keys(), TOP_KEYS)) fail(0, `top-level keys ${[...doc.keys()].join(', ')} are not the tested set`);

  const importers = new Map<string, Map<string, PnpmDep>>();
  for (const [path, value] of mapOf(doc.get('importers'), 'importers')) {
    const deps = new Map<string, PnpmDep>();
    for (const [section, entries] of mapOf(value, `importer ${path}`)) {
      if (!DEP_SECTIONS.includes(section)) fail(0, `importer ${path} has "${section}"`);
      for (const [name, entry] of mapOf(entries, `${path} ${section}`)) {
        const fields = mapOf(entry, `${path} ${name}`);
        if (!sameKeys(fields.keys(), ['specifier', 'version'])) fail(0, `${path} ${name} has other fields than specifier and version`);
        deps.set(`${section}/${name}`, { specifier: scalar(fields.get('specifier'), 'specifier'), version: scalar(fields.get('version'), 'version') });
      }
    }
    importers.set(path, deps);
  }
  const packages = new Map<string, string>();
  for (const [key, value] of mapOf(doc.get('packages'), 'packages')) {
    const resolution = mapOf(mapOf(value, `package ${key}`).get('resolution'), `resolution of ${key}`);
    if (resolution.size === 0 || [...resolution.values()].some((field) => typeof field !== 'string')) fail(0, `resolution of ${key}`);
    packages.set(key, canonical(resolution));
  }
  const snapshots = new Set<string>();
  for (const [key, value] of mapOf(doc.get('snapshots'), 'snapshots')) {
    mapOf(value, `snapshot ${key}`);
    snapshots.add(key);
  }
  return { settings: canonical(mapOf(doc.get('settings'), 'settings')), importers, packages, snapshots };
}

/** Semantic comparison (layout and the environment document do not matter). The first difference, or null when equal. */
export function comparePnpmLocks(project: PnpmLock, installed: PnpmLock): string | null {
  if (project.settings !== installed.settings) return 'the lockfile settings differ';
  for (const path of new Set([...project.importers.keys(), ...installed.importers.keys()])) {
    const a = project.importers.get(path);
    const b = installed.importers.get(path);
    if (a === undefined || b === undefined) return `importer ${path} is only in the ${a === undefined ? 'installed' : 'project'} lockfile`;
    for (const name of new Set([...a.keys(), ...b.keys()])) {
      if (a.get(name)?.version !== b.get(name)?.version) return `${path}: ${name.split('/').slice(1).join('/')} is ${b.get(name)?.version ?? 'not installed'}, the lockfile says ${a.get(name)?.version ?? 'nothing'}`;
    }
  }
  for (const key of new Set([...project.packages.keys(), ...installed.packages.keys()])) {
    if (project.packages.get(key) !== installed.packages.get(key)) return `package ${key} differs between the lockfiles`;
  }
  for (const key of new Set([...project.snapshots, ...installed.snapshots])) {
    if (project.snapshots.has(key) !== installed.snapshots.has(key)) return `snapshot ${key} is only in the ${project.snapshots.has(key) ? 'project' : 'installed'} lockfile`;
  }
  return null;
}
