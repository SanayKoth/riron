import { cliProbeId, httpProbeId, paramsOfPath } from './format.js';
import type { CliProbe, HttpProbe, Probe } from './format.js';
import type { FoundIn, Targets } from './discover.js';

export const NOT_FOUND_PATH = '/riron-probe-not-found';
export const DEFAULT_MAX_PROBES = 60;

export interface GenerateOptions {
  maxProbes?: number;
}

export interface GeneratedProbes {
  probes: Probe[];
  /** Where each probe's target was discovered (probes from a file are not listed). */
  origins: Record<string, FoundIn>;
  warnings: string[];
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function httpProbe(
  source: HttpProbe['source'],
  method: HttpProbe['request']['method'],
  path: string,
  body?: { json: unknown },
): HttpProbe {
  const params = paramsOfPath(path);
  return {
    id: httpProbeId(method, path, body),
    kind: 'http',
    source,
    request: { method, path, ...(body === undefined ? {} : { body }) },
    ...(params.length > 0 ? { params } : {}),
  };
}

/**
 * Turns discovered targets into probes. Deterministic. Order: GET (routes, pages, then the
 * not-found probe), then CLI, then POST/PUT/PATCH/DELETE last, so a mutation cannot change what
 * an earlier read sees. An `all` route is probed with GET. Over `maxProbes`, the tail is dropped
 * (so writes first) and a warning says how many.
 */
export function generateProbes(targets: Targets, options: GenerateOptions = {}): GeneratedProbes {
  const maxProbes = options.maxProbes ?? DEFAULT_MAX_PROBES;
  const origins: Record<string, FoundIn> = {};
  const reads = new Map<string, HttpProbe>();
  const writes = new Map<string, HttpProbe>();
  const cli: CliProbe[] = [];
  const note = (probe: Probe, foundIn: FoundIn | undefined): void => {
    origins[probe.id] = foundIn ?? 'both';
  };

  const addRead = (source: HttpProbe['source'], path: string, foundIn: FoundIn | undefined): void => {
    const probe = httpProbe(source, 'GET', path);
    if (reads.has(probe.id)) return;
    reads.set(probe.id, probe);
    note(probe, foundIn);
  };
  for (const route of targets.routes) {
    if (route.method === 'GET' || route.method === 'ALL') {
      addRead('generated:route', route.path, route.foundIn);
    } else {
      const body = route.method === 'DELETE' ? undefined : { json: {} };
      const probe = httpProbe('generated:route', route.method, route.path, body);
      if (!writes.has(probe.id)) {
        writes.set(probe.id, probe);
        note(probe, route.foundIn);
      }
    }
  }
  for (const page of targets.pages) addRead('generated:page', page.path, page.foundIn);

  const sortProbes = (map: Map<string, HttpProbe>): HttpProbe[] =>
    [...map.values()].sort((a, b) => compare(a.request.path, b.request.path) || compare(a.request.method, b.request.method));
  const notFound = httpProbe('generated:notfound', 'GET', NOT_FOUND_PATH);
  note(notFound, 'both');

  for (const bin of [...targets.bins].sort((a, b) => compare(a.name, b.name))) {
    for (const args of [['--help'], ['--version']]) {
      const probe: CliProbe = {
        id: cliProbeId(bin.name, args),
        kind: 'cli',
        source: 'generated:bin',
        command: { bin: bin.name, args },
      };
      cli.push(probe);
      note(probe, bin.foundIn);
    }
  }

  const all: Probe[] = [...sortProbes(reads), notFound, ...cli, ...sortProbes(writes)];
  const warnings: string[] = [];
  if (all.length > maxProbes) {
    const dropped = all.splice(maxProbes);
    for (const probe of dropped) delete origins[probe.id];
    warnings.push(`${dropped.length} probe${dropped.length === 1 ? '' : 's'} dropped: ${all.length + dropped.length} were generated, the limit is ${maxProbes}`);
  }
  return { probes: all, origins, warnings };
}
