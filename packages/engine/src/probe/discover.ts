import { readFileSync, readdirSync, statSync } from 'node:fs';
import { posix, join } from 'node:path';

/**
 * Finds routes, pages and CLI bins by scanning the project's files as text. No AI, no parser:
 * this is a heuristic built on regular expressions. Known limits:
 * - a route inside a comment or a string is found like any other (`// app.get('/x', ...)`);
 * - mounted routers (`app.use('/api', router)`) are not resolved, so their routes have no prefix;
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

// <ident>.<method>( 'path' | "path" | `path`
const EXPRESS_ROUTE =
  /\b[A-Za-z_$][\w$]*\s*\.\s*(get|post|put|patch|delete|all)\s*\(\s*(?:'([^'\\\n]*)'|"([^"\\\n]*)"|`([^`\\]*)`)/g;
const USE_MOUNT = /\.\s*use\s*\(\s*(?:'(\/[^'\\\n]*)'|"(\/[^"\\\n]*)"|`(\/[^`\\]*)`)\s*,([^\n]{0,80})/g;

/** Normalises `:id?` style params to `:id`. Other characters are kept as written. */
function cleanExpressPath(path: string): string {
  return path
    .split('/')
    .map((segment) => /^:[A-Za-z_]\w*[?*+]$/.test(segment) ? segment.slice(0, -1) : segment)
    .join('/');
}

export function scanExpressRoutes(text: string, file: string): { routes: Route[]; warnings: string[] } {
  const routes: Route[] = [];
  const warnings: string[] = [];
  for (const match of text.matchAll(EXPRESS_ROUTE)) {
    const path = match[2] ?? match[3] ?? match[4];
    if (path === undefined || !path.startsWith('/') || path.includes('${') || /\s/.test(path)) continue;
    routes.push({
      method: (match[1] as string).toUpperCase() as RouteMethod,
      path: cleanExpressPath(path),
      file,
      line: lineOf(text, match.index),
      framework: 'express',
    });
  }
  for (const match of text.matchAll(USE_MOUNT)) {
    const rest = (match[4] ?? '').trim();
    if (/^express\s*\.\s*static\b/.test(rest) || /^(?:cors|helmet|morgan|compression)\b/.test(rest)) continue;
    if (/^[A-Za-z_$][\w$.]*\s*(?:[,)]|$)/.test(rest) || /^require\s*\(/.test(rest) || /[Rr]outer/.test(rest)) {
      const prefix = match[1] ?? match[2] ?? match[3];
      warnings.push(`${file}:${lineOf(text, match.index)}: router mounted at "${prefix}" is not resolved; its routes are found without the prefix`);
    }
  }
  return { routes, warnings };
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
 */
export function discoverTargets(projectDir: string): Targets {
  const warnings: string[] = [];
  const routes = new Map<string, Route>();
  const pages = new Map<string, Page>();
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
          if (methods.length === 0) warnings.push(`${file.rel}: no exported GET/POST/PUT/PATCH/DELETE found`);
          const path = nextRoutePath(root.inner, 'app');
          for (const method of methods) addRoute({ method, path, file: file.rel, line: 1, framework: 'next-app' });
          continue;
        }
      } else if (root.inner.startsWith('api/') || root.inner === 'api.js' || root.inner === 'api.ts') {
        const path = nextRoutePath(root.inner, 'pages');
        addRoute({ method: 'GET', path, file: file.rel, line: 1, framework: 'next-pages' });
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
    const found = scanExpressRoutes(text, file.rel);
    for (const route of found.routes) addRoute(route);
    for (const warning of found.warnings) if (!warnings.includes(warning)) warnings.push(warning);
  }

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
