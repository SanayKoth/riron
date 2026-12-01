import { readFileSync, readdirSync, statSync } from 'node:fs';
import { posix, join } from 'node:path';

/**
 * Finds routes, pages and CLI bins by scanning the project's files as text. No AI, no parser:
 * this is a heuristic built on regular expressions. Known limits:
 * - a route inside a comment or a string is found like any other (`// app.get('/x', ...)`);
 * - mounted routers are only partly resolved (see `discoverTargets`); the rest keep no prefix;
 * - any `<ident>.get|post|put|patch|delete|all('/literal'` counts, so an HTTP client call such as
 *   `axios.get('/x')` is also found; such probes just return 404 in the reference.
 */
export type RouteMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'ALL';
export type FoundIn = 'reference' | 'new' | 'both';

export interface Route {
  method: RouteMethod;
  /** Starts with "/". Params are written `:name`. */
  path: string;
  /** Project-relative, "/"-separated. */
  file: string;
  line: number;
  framework: 'express' | 'next-app' | 'next-pages';
  foundIn?: FoundIn;
}

export interface Page {
  path: string;
  file: string;
  framework: 'next-app' | 'next-pages';
  foundIn?: FoundIn;
}

export interface Bin {
  name: string;
  /** Path of the bin's file relative to the project, "/"-separated. */
  file: string;
  foundIn?: FoundIn;
}

export interface Targets {
  routes: Route[];
  pages: Page[];
  bins: Bin[];
  warnings: string[];
}

export const SKIPPED_DIRS: ReadonlySet<string> = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'out', 'coverage']);
/** Test folders are skipped everywhere, except `test` and `tests` inside a Next.js router root, where a folder name is a URL segment. */
const TEST_DIRS: ReadonlySet<string> = new Set(['test', 'tests', '__tests__']);
const ROUTER_ONLY_TEST_DIRS: ReadonlySet<string> = new Set(['test', 'tests']);
const TEST_FILE = /\.(?:test|spec)\.[^/]+$/;
export const MAX_SCANNED_FILE_BYTES = 512 * 1024;
const SOURCE_FILE = /\.(?:js|cjs|mjs|ts|tsx|jsx)$/;
const WRITING_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

/** `a\b\c` and `a/b/c` both become `a/b/c`. */
export function toPosixPath(path: string): string {
  return path.replace(/\\/g, '/');
}

/** Converts a `[id]`, `[...slug]` or `[[...slug]]` segment to `:name`; other segments are returned as they are. */
function nextSegment(segment: string): string {
  const match = /^\[\[?(?:\.\.\.)?([^\]]+)\]\]?$/.exec(segment);
  return match?.[1] === undefined ? segment : `:${match[1]}`;
}

/**
 * Route path of a Next.js file, from its path relative to the `app` or `pages` folder (either
 * kind of slash). `kind` says how the file name is read: `app` files are `page`/`route` inside a
 * folder; `pages` files are the route themselves (`index` is the folder).
 */
export function nextRoutePath(relativeToRouter: string, kind: 'app' | 'pages'): string {
  const parts = toPosixPath(relativeToRouter).split('/').filter((part) => part !== '');
  const file = parts.pop() ?? '';
  const stem = file.replace(/\.[^.]+$/, '');
  const segments = parts.filter((part) => !/^\(.*\)$/.test(part)).map(nextSegment);
  if (kind === 'pages' && stem !== 'index') segments.push(nextSegment(stem));
  return `/${segments.join('/')}`;
}

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = text.indexOf('\n'); i !== -1 && i < index; i = text.indexOf('\n', i + 1)) line += 1;
  return line;
}

// <receiver>.<method>( 'path' | "path" | `path`
const EXPRESS_ROUTE =
  /\b([A-Za-z_$][\w$]*)\s*\.\s*(get|post|put|patch|delete|all)\s*\(\s*(?:'([^'\\\n]*)'|"([^"\\\n]*)"|`([^`\\]*)`)/g;
// [<receiver>].use( and [<receiver>].register( ; the arguments are read by `callArgs`.
const USE_CALL = /(?:([A-Za-z_$][\w$]*)\s*)?\.\s*use\s*\(/g;
const REGISTER_CALL = /(?:([A-Za-z_$][\w$]*)\s*)?\.\s*register\s*\(/g;
const ROUTER_DECLARATION = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(?:express\s*\.\s*)?Router\s*\(/g;
const REQUIRE_BINDING = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*require\s*\(\s*(['"])(\.{1,2}(?:\/[^'"\n]*)?)\2\s*\)(?!\s*[.[(])/g;
const DEFAULT_IMPORT = /\bimport\s+([A-Za-z_$][\w$]*)\s*(?:,\s*(?:\{[^}]*\}|\*\s*as\s+[\w$]+)\s*)?from\s*(['"])(\.{1,2}(?:\/[^'"\n]*)?)\2/g;
const NAMESPACE_IMPORT = /\bimport\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s*from\s*(['"])(\.{1,2}(?:\/[^'"\n]*)?)\2/g;
const INLINE_REQUIRE = /^require\s*\(\s*(['"`])(\.{1,2}(?:\/[^'"`\n]*)?)\1\s*\)$/;
const UNRESOLVED_TAIL = 'is not resolved; its routes are found without the prefix';
const MODULE_EXTENSIONS = ['.js', '.cjs', '.mjs', '.ts'] as const;
const MAX_MOUNT_DEPTH = 3;
const MAX_PREFIXES = 20;

/** Normalises `:id?` style params to `:id`. Other characters are kept as written. */
function cleanExpressPath(path: string): string {
  return path
    .split('/')
    .map((segment) => /^:[A-Za-z_]\w*[?*+]$/.test(segment) ? segment.slice(0, -1) : segment)
    .join('/');
}

/** A mount prefix with one leading slash, no trailing slash and no `//`; `/` and the empty string both become `""`. */
function normalizePrefix(prefix: string): string {
  const collapsed = prefix.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  return collapsed === '' || collapsed.startsWith('/') ? collapsed : `/${collapsed}`;
}

/** `/todos` + `/` gives `/todos`; `/todos` + `/:id` gives `/todos/:id`. An empty prefix leaves the path as written. */
function joinPath(prefix: string, path: string): string {
  if (prefix === '') return path;
  const joined = `${prefix}${path}`.replace(/\/{2,}/g, '/');
  return joined.length > 1 ? joined.replace(/\/+$/, '') : joined;
}

interface CallArg {
  text: string;
  /** Index in the source of the character after the argument (the comma or the closing parenthesis). */
  end: number;
}

/** Splits the arguments of the call whose `(` is at `open` at the top level. Null when it is not closed within 1500 characters. */
function callArgs(text: string, open: number): CallArg[] | null {
  const args: CallArg[] = [];
  const limit = Math.min(text.length, open + 1500);
  let depth = 0;
  let start = open + 1;
  let quote = '';
  const push = (end: number): void => {
    const arg = text.slice(start, end).trim();
    if (arg !== '') args.push({ text: arg, end });
  };
  for (let i = open + 1; i < limit; i += 1) {
    const char = text[i] as string;
    if (quote !== '') {
      if (char === '\\') i += 1;
      else if (char === quote) quote = '';
    } else if (char === "'" || char === '"' || char === '`') {
      quote = char;
    } else if (char === '(' || char === '[' || char === '{') {
      depth += 1;
    } else if (char === ')' || char === ']' || char === '}') {
      if (depth > 0) depth -= 1;
      else if (char === ')') {
        push(i);
        return args;
      } else return null;
    } else if (char === ',' && depth === 0) {
      push(i);
      start = i + 1;
    }
  }
  return null;
}

/** The value of a plain string or template literal; `dynamic` when a template holds `${`. */
function stringLiteral(arg: string): { value: string; dynamic: boolean } | null {
  const match = /^(?:'([^'\\\n]*)'|"([^"\\\n]*)"|`([^`\\]*)`)$/.exec(arg);
  const value = match?.[1] ?? match?.[2] ?? match?.[3];
  return value === undefined ? null : { value, dynamic: value.includes('${') };
}

/** What a mount hands to the router: a router made in the same file, or a relative module. */
type MountTarget = { kind: 'local'; ident: string } | { kind: 'file'; spec: string };

interface Mount {
  index: number;
  line: number;
  /** The identifier the mount is called on (`app` in `app.use(...)`), when there is one. */
  receiver: string | undefined;
  /** Null when the prefix cannot be read (computed, or a template with `${`). */
  prefix: string | null;
  targets: MountTarget[];
  /** Said (after `file:line: `) when the mount cannot be resolved; null when it is not worth a warning. */
  warning: string | null;
}

interface FileScan {
  file: string;
  /** Each route as written, with the identifier it was called on. */
  routes: { route: Route; receiver: string }[];
  /** Routers made in this file (`const r = express.Router()`). */
  routers: Set<string>;
  mounts: Mount[];
}

function scanExpressFile(text: string, file: string): FileScan {
  const routes: FileScan['routes'] = [];
  for (const match of text.matchAll(EXPRESS_ROUTE)) {
    const path = match[3] ?? match[4] ?? match[5];
    if (path === undefined || !path.startsWith('/') || path.includes('${') || /\s/.test(path)) continue;
    routes.push({
      receiver: match[1] as string,
      route: {
        method: (match[2] as string).toUpperCase() as RouteMethod,
        path: cleanExpressPath(path),
        file,
        line: lineOf(text, match.index),
        framework: 'express',
      },
    });
  }

  const routers = new Set<string>();
  for (const match of text.matchAll(ROUTER_DECLARATION)) routers.add(match[1] as string);
  const bindings = new Map<string, string>();
  for (const pattern of [REQUIRE_BINDING, DEFAULT_IMPORT, NAMESPACE_IMPORT]) {
    for (const match of text.matchAll(pattern)) bindings.set(match[1] as string, match[3] as string);
  }
  const targetOf = (arg: string): MountTarget | null => {
    if (/^[A-Za-z_$][\w$]*$/.test(arg)) {
      if (routers.has(arg)) return { kind: 'local', ident: arg };
      const spec = bindings.get(arg);
      return spec === undefined ? null : { kind: 'file', spec };
    }
    const inline = INLINE_REQUIRE.exec(arg);
    return inline === null ? null : { kind: 'file', spec: inline[2] as string };
  };
  const targetsOf = (args: CallArg[]): MountTarget[] => args.flatMap((arg) => targetOf(arg.text) ?? []);

  const mounts: Mount[] = [];
  for (const match of text.matchAll(USE_CALL)) {
    const args = callArgs(text, match.index + match[0].length - 1);
    const first = args?.[0];
    if (args === null || first === undefined) continue;
    const base = { index: match.index, line: lineOf(text, match.index + match[0].indexOf('.')), receiver: match[1] };
    const found = stringLiteral(first.text);
    const literal = found === null || found.dynamic ? null : found;
    if (literal !== null && literal.value.startsWith('/')) {
      const rest = text.slice(first.end + 1).split('\n')[0]?.slice(0, 80).trim() ?? '';
      if (/^express\s*\.\s*static\b/.test(rest) || /^(?:cors|helmet|morgan|compression)\b/.test(rest)) continue;
      const unresolvable = /^[A-Za-z_$][\w$.]*\s*(?:[,)]|$)/.test(rest) || /^require\s*\(/.test(rest) || /[Rr]outer/.test(rest);
      mounts.push({
        ...base,
        prefix: normalizePrefix(literal.value),
        targets: targetsOf(args.slice(1)),
        warning: unresolvable ? `router mounted at "${literal.value}" ${UNRESOLVED_TAIL}` : null,
      });
    } else if (found === null && (args.length === 1 || targetOf(first.text) !== null)) {
      // `use(router)` or `use(middleware, router)`: a mount at the root.
      const targets = targetsOf(args);
      if (targets.length > 0) mounts.push({ ...base, prefix: '', targets, warning: null });
    } else if ((found === null || found.dynamic) && args.length > 1 && /^(?:[A-Za-z_$][\w$.]*|`.*|[^()]*\+.*)$/s.test(first.text)) {
      // `use(prefix, router)` where the prefix is a variable or an expression.
      const routerLike = args.slice(1).some((arg) => targetOf(arg.text) !== null || /^require\s*\(/.test(arg.text) || /[Rr]outer/.test(arg.text));
      const shown = first.text.length > 40 ? `${first.text.slice(0, 37)}...` : first.text;
      if (routerLike) mounts.push({ ...base, prefix: null, targets: [], warning: `router mounted at a computed prefix (${shown}) ${UNRESOLVED_TAIL}` });
    }
  }
  for (const match of text.matchAll(REGISTER_CALL)) {
    const args = callArgs(text, match.index + match[0].length - 1);
    const options = args?.[1]?.text;
    if (args === null || options === undefined || !options.startsWith('{')) continue;
    if (!/(?:^|[{,\s])prefix\s*(?::|,|\})/.test(options)) continue;
    const prefix = /(?:^|[{,\s])prefix\s*:\s*(?:'([^'\\\n]*)'|"([^"\\\n]*)"|`([^`\\$]*)`)\s*(?:[,}]|$)/.exec(options);
    const value = prefix?.[1] ?? prefix?.[2] ?? prefix?.[3];
    const target = targetOf((args[0] as CallArg).text);
    mounts.push({
      index: match.index,
      line: lineOf(text, match.index + match[0].indexOf('.')),
      receiver: match[1],
      prefix: value === undefined ? null : normalizePrefix(value),
      targets: target === null ? [] : [target],
      warning: `plugin registered with ${value === undefined ? 'a computed prefix' : `prefix "${value}"`} ${UNRESOLVED_TAIL}`,
    });
  }
  mounts.sort((a, b) => a.index - b.index);
  return { file, routes, routers, mounts };
}

/**
 * Resolves a relative module specifier to a scanned file: the exact path, then `.js`, `.cjs`,
 * `.mjs`, `.ts`, then `/index` with those extensions (and `x.js` to `x.ts`, for TypeScript ESM).
 * Only files in `files` can be the answer, so nothing outside the project or in a skipped folder is read.
 */
function resolveModule(from: string, spec: string, files: ReadonlySet<string>): string | null {
  if (!/^\.\.?(?:\/|$)/.test(spec)) return null;
  const base = posix.normalize(posix.join(posix.dirname(from), spec)).replace(/\/+$/, '');
  if (base === '..' || base.startsWith('../') || base.startsWith('/')) return null;
  const candidates = [
    base,
    ...MODULE_EXTENSIONS.map((ext) => `${base}${ext}`),
    ...MODULE_EXTENSIONS.map((ext) => posix.join(base, `index${ext}`)),
    ...(/\.(?:js|cjs|mjs)$/.test(base) ? [base.replace(/\.(?:js|cjs|mjs)$/, '.ts')] : []),
  ];
  return candidates.find((candidate) => files.has(candidate)) ?? null;
}

interface MountEdge {
  parent: string;
  prefix: string;
  kind: 'local' | 'file';
}

/** A router made inside a file is a node of its own; its key is `<file>\0<ident>`, a file's key is its path. */
const localNode = (file: string, ident: string): string => `${file}\0${ident}`;
const fileOfNode = (node: string): string => (node.includes('\0') ? node.slice(0, node.indexOf('\0')) : node);

/**
 * Every full prefix a node is reached under. A node nobody mounts has the empty prefix (a router
 * made in a file nobody mounts inherits the file's prefixes). `trail` guards against cycles and
 * `hops` counts the file-to-file mounts followed; a mount that would close a cycle or pass the depth
 * limit is left out, and the file is flagged.
 */
function prefixesOf(node: string, trail: readonly string[], hops: number, edges: ReadonlyMap<string, MountEdge[]>, flagged: Set<string>): string[] {
  const incoming = edges.get(node);
  if (incoming === undefined) {
    return node.includes('\0') ? prefixesOf(fileOfNode(node), [...trail, node], hops, edges, flagged) : [''];
  }
  const out = new Set<string>();
  for (const edge of incoming) {
    if (edge.parent === node || trail.includes(edge.parent) || (edge.kind === 'file' && hops >= MAX_MOUNT_DEPTH)) {
      flagged.add(fileOfNode(node));
      continue;
    }
    for (const parent of prefixesOf(edge.parent, [...trail, node], hops + (edge.kind === 'file' ? 1 : 0), edges, flagged)) {
      out.add(normalizePrefix(`${parent}${edge.prefix}`));
    }
  }
  return out.size === 0 ? [''] : [...out].slice(0, MAX_PREFIXES);
}

/**
 * Applies the mounts found across `scans`. A route called on a router that is mounted in its own
 * file gets that mount's prefix; every route of a mounted file gets the prefixes the file is mounted
 * under (and only those). Mounts that cannot be resolved leave their routes bare and warn.
 */
function resolveMounts(scans: ReadonlyMap<string, FileScan>): Map<string, { routes: Route[]; warnings: string[] }> {
  const files = new Set(scans.keys());
  const edges = new Map<string, MountEdge[]>();
  const results = new Map<string, { routes: Route[]; warnings: string[] }>();
  for (const scan of scans.values()) {
    const warnings: string[] = [];
    for (const mount of scan.mounts) {
      const children = mount.targets.flatMap((target): string[] => {
        if (target.kind === 'local') return [localNode(scan.file, target.ident)];
        const resolved = resolveModule(scan.file, target.spec, files);
        return resolved === null ? [] : [resolved];
      });
      if (mount.prefix === null || children.length === 0) {
        if (mount.warning !== null) warnings.push(`${scan.file}:${mount.line}: ${mount.warning}`);
        continue;
      }
      const parent = mount.receiver !== undefined && scan.routers.has(mount.receiver) ? localNode(scan.file, mount.receiver) : scan.file;
      for (const child of children) {
        const kind = child.includes('\0') ? 'local' : 'file';
        edges.set(child, [...(edges.get(child) ?? []), { parent, prefix: mount.prefix, kind }]);
      }
    }
    results.set(scan.file, { routes: [], warnings });
  }
  const flagged = new Set<string>();
  for (const scan of scans.values()) {
    const result = results.get(scan.file) as { routes: Route[]; warnings: string[] };
    for (const { route, receiver } of scan.routes) {
      const node = scan.routers.has(receiver) ? localNode(scan.file, receiver) : scan.file;
      for (const prefix of prefixesOf(node, [], 0, edges, flagged)) {
        result.routes.push(prefix === '' ? route : { ...route, path: joinPath(prefix, route.path) });
      }
    }
  }
  for (const file of flagged) {
    results.get(file)?.warnings.push(`${file}: router mounts form a cycle or nest deeper than ${MAX_MOUNT_DEPTH} levels; some prefixes are not fully resolved`);
  }
  return results;
}

const NEXT_METHODS = /export\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE)\b|export\s+const\s+(GET|POST|PUT|PATCH|DELETE)\b/g;

export function nextRouteMethods(text: string): RouteMethod[] {
  const found = new Set<RouteMethod>();
  for (const match of text.matchAll(NEXT_METHODS)) found.add((match[1] ?? match[2]) as RouteMethod);
  return WRITING_METHODS.filter((method) => found.has(method));
}

interface ProjectFile {
  /** Project-relative, "/"-separated. */
  rel: string;
  abs: string;
}

function listProjectFiles(projectDir: string): ProjectFile[] {
  const out: ProjectFile[] = [];
  const walk = (dir: string, prefix: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name)) continue;
        if (TEST_DIRS.has(entry.name) && !(ROUTER_ONLY_TEST_DIRS.has(entry.name) && nextRoot(`${rel}/`) !== null)) continue;
        walk(abs, rel);
      } else if (entry.isFile()) {
        if (TEST_FILE.test(entry.name)) continue;
        out.push({ rel, abs });
      }
    }
  };
  walk(projectDir, '');
  return out;
}

function readSmallText(file: ProjectFile): string | null {
  try {
    if (statSync(file.abs).size > MAX_SCANNED_FILE_BYTES) return null;
    return readFileSync(file.abs, 'utf8');
  } catch {
    return null;
  }
}

const NEXT_ROOTS = ['app', 'src/app', 'pages', 'src/pages'] as const;
const NEXT_PAGE_FILE = /\.(?:js|jsx|ts|tsx)$/;

function nextRoot(rel: string): { kind: 'app' | 'pages'; inner: string } | null {
  for (const root of NEXT_ROOTS) {
    if (rel.startsWith(`${root}/`)) {
      return { kind: root.endsWith('app') ? 'app' : 'pages', inner: rel.slice(root.length + 1) };
    }
  }
  return null;
}

export function readPackageBins(projectDir: string, warnings: string[] = []): Bin[] {
  let pkg: unknown;
  try {
    pkg = JSON.parse(readFileSync(join(projectDir, 'package.json'), 'utf8'));
  } catch {
    return [];
  }
  if (typeof pkg !== 'object' || pkg === null) return [];
  const { bin, name } = pkg as { bin?: unknown; name?: unknown };
  const entries: [string, string][] = [];
  if (typeof bin === 'string') {
    if (typeof name === 'string' && name !== '') entries.push([name.replace(/^@[^/]+\//, ''), bin]);
    else warnings.push('package.json has a string "bin" but no "name", so the bin has no name');
  } else if (typeof bin === 'object' && bin !== null) {
    for (const [binName, file] of Object.entries(bin)) {
      if (typeof file === 'string') entries.push([binName, file]);
    }
  }
  return entries
    .map(([binName, file]): Bin => ({ name: binName, file: posix.normalize(toPosixPath(file)).replace(/^\.\//, '') }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

const routeKey = (route: { method: string; path: string }): string => `${route.method} ${route.path}`;

/**
 * Reads files only. Skips node_modules, .git, build output, files over 512 KB, test files
 * (`*.test.*`, `*.spec.*`) and `__tests__` folders everywhere, and `test`/`tests` folders
 * except inside a Next.js router root (`app`, `src/app`, `pages`, `src/pages`), where a folder
 * name is a URL segment.
 *
 * Mounted routers are resolved by text scan, with these forms:
 * - Express `X.use('/prefix', IDENT)` (also `X.use(IDENT)`, a mount at the root, and an inline
 *   `require('./rel')`), where IDENT is a router made in the same file (`express.Router()`,
 *   `Router()`) or a binding from a relative `require('./rel')` or a default or namespace import;
 * - Fastify `X.register(IDENT, { prefix: '/prefix' })` with a string-literal prefix, where IDENT is
 *   a relative default import or `require`.
 * A same-file router gives the prefix to the routes called on it. A mounted file gives every route
 * in it its prefixes, and only those (so twice mounted means two sets). Mounts nest up to 3 files
 * deep, with a guard against cycles. Relative specifiers are tried as written, with `.js`, `.cjs`,
 * `.mjs`, `.ts`, then `/index.*`; only scanned project files are ever resolved.
 * Not resolved (the routes stay bare and a warning is added): a computed prefix, a package
 * specifier, a named import, a same-file plugin function, a router passed through another variable
 * or call, `register` without a `prefix` literal (never a mount), and anything deeper than 3 levels.
 */
export function discoverTargets(projectDir: string): Targets {
  const warnings: string[] = [];
  const routes = new Map<string, Route>();
  const pages = new Map<string, Page>();
  const scans = new Map<string, FileScan>();
  // Express files are resolved once every file has been scanned; the steps keep the original order.
  const steps: (() => void)[] = [];
  const addRoute = (route: Route): void => {
    if (!routes.has(routeKey(route))) routes.set(routeKey(route), route);
  };

  for (const file of listProjectFiles(projectDir)) {
    const root = nextRoot(file.rel);
    const isSource = SOURCE_FILE.test(file.rel);
    if (root !== null && NEXT_PAGE_FILE.test(file.rel)) {
      const name = posix.basename(file.rel).replace(/\.[^.]+$/, '');
      if (root.kind === 'app') {
        if (name === 'page') {
          const path = nextRoutePath(root.inner, 'app');
          if (!pages.has(path)) pages.set(path, { path, file: file.rel, framework: 'next-app' });
          continue;
        }
        if (name === 'route' && !/\.(?:jsx|tsx)$/.test(file.rel)) {
          const text = readSmallText(file);
          if (text === null) continue;
          const methods = nextRouteMethods(text);
          if (methods.length === 0) steps.push(() => warnings.push(`${file.rel}: no exported GET/POST/PUT/PATCH/DELETE found`));
          const path = nextRoutePath(root.inner, 'app');
          for (const method of methods) steps.push(() => addRoute({ method, path, file: file.rel, line: 1, framework: 'next-app' }));
          continue;
        }
      } else if (root.inner.startsWith('api/') || root.inner === 'api.js' || root.inner === 'api.ts') {
        const path = nextRoutePath(root.inner, 'pages');
        steps.push(() => addRoute({ method: 'GET', path, file: file.rel, line: 1, framework: 'next-pages' }));
        continue;
      } else if (!['_app', '_document', '_error'].includes(name)) {
        const path = nextRoutePath(root.inner, 'pages');
        if (!pages.has(path)) pages.set(path, { path, file: file.rel, framework: 'next-pages' });
        continue;
      } else {
        continue;
      }
    }
    if (!isSource) continue;
    const text = readSmallText(file);
    if (text === null) continue;
    scans.set(file.rel, scanExpressFile(text, file.rel));
    steps.push(() => {
      const found = resolved.get(file.rel) as { routes: Route[]; warnings: string[] };
      for (const route of found.routes) addRoute(route);
      for (const warning of found.warnings) if (!warnings.includes(warning)) warnings.push(warning);
    });
  }
  const resolved = resolveMounts(scans);
  for (const step of steps) step();

  return {
    routes: [...routes.values()],
    pages: [...pages.values()],
    bins: readPackageBins(projectDir, warnings),
    warnings,
  };
}

function tag<T extends { foundIn?: FoundIn }>(items: T[], foundIn: FoundIn): T[] {
  return items.map((item) => ({ ...item, foundIn }));
}

/** Union of the targets of the reference and the new version; each item says where it was found. */
export function unionTargets(reference: Targets, next: Targets): Targets {
  const merge = <T extends { foundIn?: FoundIn }>(a: T[], b: T[], key: (item: T) => string): T[] => {
    const out = new Map<string, T>();
    for (const item of tag(a, 'reference')) out.set(key(item), item);
    for (const item of tag(b, 'new')) {
      const existing = out.get(key(item));
      if (existing === undefined) out.set(key(item), item);
      else existing.foundIn = 'both';
    }
    return [...out.values()];
  };
  return {
    routes: merge(reference.routes, next.routes, routeKey),
    pages: merge(reference.pages, next.pages, (page) => page.path),
    bins: merge(reference.bins, next.bins, (bin) => bin.name),
    warnings: [...new Set([...reference.warnings, ...next.warnings])],
  };
}
