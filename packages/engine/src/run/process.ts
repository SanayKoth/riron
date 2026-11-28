import { execFile } from 'node:child_process';

export interface ProcInfo {
  pid: number;
  ppid: number;
  pgid: number;
  rssKb: number;
}

/** Parses the output of `ps -A -o pid=,ppid=,pgid=,rss=`. Lines that do not fit are skipped. */
export function parsePsOutput(text: string): ProcInfo[] {
  const out: ProcInfo[] = [];
  for (const line of text.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
    if (match === null) continue;
    out.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      rssKb: Number(match[4]),
    });
  }
  return out;
}

function execFileText(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

/** macOS (and other BSD/Linux ps): one snapshot of every process. */
export async function listProcesses(): Promise<ProcInfo[]> {
  return parsePsOutput(await execFileText('/bin/ps', ['-A', '-o', 'pid=,ppid=,pgid=,rss=']));
}

/**
 * Parses `lsof -F pn` output: `p<pid>` lines, each followed by `n<addr>:<port>` lines (the
 * address may be `*`, `127.0.0.1`, `[::1]` and so on). Returns port -> owning pids.
 */
export function parseLsofListening(text: string): Map<number, number[]> {
  const ports = new Map<number, number[]>();
  let pid: number | null = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('p')) {
      const value = Number(line.slice(1));
      pid = Number.isInteger(value) && value > 0 ? value : null;
    } else if (line.startsWith('n') && pid !== null) {
      const match = /:(\d+)$/.exec(line);
      if (match === null) continue;
      const port = Number(match[1]);
      const owners = ports.get(port);
      if (owners === undefined) ports.set(port, [pid]);
      else if (!owners.includes(pid)) owners.push(pid);
    }
  }
  return ports;
}

/** TCP ports that any of the pids is listening on: port -> owning pids. lsof exits 1 for "none". */
export function listListeningPorts(pids: number[]): Promise<Map<number, number[]>> {
  if (pids.length === 0) return Promise.resolve(new Map());
  return new Promise((resolve, reject) => {
    execFile(
      '/usr/sbin/lsof',
      ['-nP', '-a', '-iTCP', '-sTCP:LISTEN', '-p', pids.join(','), '-Fpn'],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => {
        // Exit code 1 means nothing matched (or one pid had already gone); stdout is still valid.
        if (error && error.code !== 1) {
          reject(error);
        } else {
          resolve(parseLsofListening(stdout));
        }
      },
    );
  });
}

/** The command line of one pid, or null if it is not running. */
export async function readProcessCommand(pid: number): Promise<string | null> {
  try {
    const text = (await execFileText('/bin/ps', ['-o', 'command=', '-p', String(pid)])).trim();
    return text === '' ? null : text;
  } catch {
    return null; // ps exits 1 when the pid does not exist
  }
}

/** The root, every descendant (walking ppid links) and every member of the root's group. */
export function findTreePids(procs: readonly ProcInfo[], rootPid: number, pgid: number): Set<number> {
  const children = new Map<number, number[]>();
  for (const proc of procs) {
    const list = children.get(proc.ppid);
    if (list) list.push(proc.pid);
    else children.set(proc.ppid, [proc.pid]);
  }
  const tree = new Set<number>();
  // Group members count even if their parent is gone; their own children follow them.
  const queue = [rootPid, ...procs.filter((proc) => proc.pgid === pgid).map((proc) => proc.pid)];
  while (queue.length > 0) {
    const pid = queue.pop() as number;
    if (tree.has(pid)) continue;
    tree.add(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  // Only processes that exist: the root may already be gone.
  const alive = new Set(procs.map((proc) => proc.pid));
  for (const pid of tree) if (!alive.has(pid)) tree.delete(pid);
  return tree;
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function isGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function signalIgnoringGone(target: number, signal: NodeJS.Signals): void {
  try {
    process.kill(target, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Remembers every pid seen in the app's tree. A grandchild that daemonizes (parent dies, new
 * session) leaves both the ppid chain and the group, so it is only findable from earlier polls.
 * A pid that disappears from the process table is forgotten, so a reused pid is not mistaken
 * for it.
 */
export class TreeTracker {
  private seen = new Set<number>();

  constructor(
    readonly rootPid: number,
    readonly pgid: number,
  ) {}

  /** Folds one process listing into the tracker. Returns the current RSS of the tree in KB. */
  observe(procs: readonly ProcInfo[]): number {
    const alive = new Map(procs.map((proc) => [proc.pid, proc]));
    const current = findTreePids(procs, this.rootPid, this.pgid);
    const next = new Set<number>(current);
    for (const pid of this.seen) if (alive.has(pid)) next.add(pid);
    this.seen = next;
    let rss = 0;
    for (const pid of next) rss += alive.get(pid)?.rssKb ?? 0;
    return rss;
  }

  /** Pids to signal given a fresh listing: current tree plus earlier-seen pids still alive. */
  targets(procs: readonly ProcInfo[]): Set<number> {
    const alive = new Set(procs.map((proc) => proc.pid));
    const targets = findTreePids(procs, this.rootPid, this.pgid);
    for (const pid of this.seen) if (alive.has(pid)) targets.add(pid);
    return targets;
  }
}

export interface KillTreeResult {
  /** Pids still alive after SIGKILL. */
  remaining: number[];
  warnings: string[];
}

export interface KillTreeOptions {
  tracker: TreeTracker;
  /** Time between SIGTERM and SIGKILL. Default 3000. */
  graceMs?: number;
}

/**
 * SIGTERM to the process group and to every other descendant, wait up to `graceMs`, SIGKILL
 * whatever is left, then confirm with ps that nothing remains.
 */
export async function killTree(options: KillTreeOptions): Promise<KillTreeResult> {
  const { tracker } = options;
  const graceMs = options.graceMs ?? 3000;
  const { pgid, rootPid } = tracker;
  const ownPid = process.pid;
  // Never signal init, ourselves, or a "group" that cannot be the app's own.
  const groupSafe = pgid > 1 && pgid !== ownPid;
  const safe = (pid: number) => pid > 1 && pid !== ownPid;

  const procs = await listProcesses();
  const targets = tracker.targets(procs);
  targets.add(rootPid);

  const signalAll = (signal: NodeJS.Signals): void => {
    if (groupSafe) signalIgnoringGone(-pgid, signal);
    for (const pid of targets) if (safe(pid)) signalIgnoringGone(pid, signal);
  };
  const anyAlive = (): boolean => [...targets].some((pid) => safe(pid) && isPidAlive(pid)) || (groupSafe && isGroupAlive(pgid));
  const waitGone = async (ms: number): Promise<void> => {
    const deadline = Date.now() + ms;
    while (anyAlive() && Date.now() < deadline) await sleep(50);
  };

  signalAll('SIGTERM');
  await waitGone(graceMs);
  if (anyAlive()) {
    // Anything started after the first listing (e.g. by a dying parent) is found again here.
    for (const pid of tracker.targets(await listProcesses())) targets.add(pid);
    signalAll('SIGKILL');
    await waitGone(2000);
  }

  const after = await listProcesses();
  const leftovers = new Set<number>();
  for (const proc of after) {
    if ((targets.has(proc.pid) || proc.pgid === pgid) && safe(proc.pid) && proc.pid !== ownPid) {
      leftovers.add(proc.pid);
    }
  }
  const remaining = [...leftovers].sort((a, b) => a - b);
  const warnings = remaining.length > 0 ? [`processes still alive after kill: ${remaining.join(', ')}`] : [];
  return { remaining, warnings };
}
