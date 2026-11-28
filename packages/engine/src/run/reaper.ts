import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { TreeTracker, isGroupAlive, isPidAlive, killTree, listProcesses, readProcessCommand } from './process.js';
import { RUNS_DIR, removeRunWorkspace } from './workspace.js';

export const RUN_RECORD_FILE = 'run.json';
export const ORPHAN_DIR_MAX_AGE_MS = 60 * 60_000;

export interface RunRecord {
  /** Pid of the app process (the leader of its process group). */
  pid: number;
  pgid: number;
  port: number;
  startedAt: string;
  command: string[];
  /**
   * Pid of the engine that started the run. Not in the original spec: lets a second engine's
   * reaper leave the first engine's live runs alone.
   */
  ownerPid?: number;
}

export function writeRunRecord(runDir: string, record: RunRecord): void {
  writeFileSync(join(runDir, RUN_RECORD_FILE), `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

export function readRunRecord(runDir: string): RunRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(join(runDir, RUN_RECORD_FILE), 'utf8')) as Record<string, unknown>;
    const { pid, pgid, port, startedAt, command, ownerPid } = parsed;
    if (
      typeof pid !== 'number' ||
      typeof pgid !== 'number' ||
      typeof port !== 'number' ||
      typeof startedAt !== 'string' ||
      !Array.isArray(command) ||
      command.length === 0 ||
      !command.every((arg) => typeof arg === 'string')
    ) {
      return null;
    }
    return { pid, pgid, port, startedAt, command: command as string[], ...(typeof ownerPid === 'number' ? { ownerPid } : {}) };
  } catch {
    return null;
  }
}

export interface ReapResult {
  /** Run ids whose process group was killed. */
  killed: string[];
  /** Run ids whose folder was removed (killed or not). */
  removed: string[];
  /** Run ids left alone because their engine is still running. */
  skipped: string[];
  /** Run ids whose pid now belongs to a different program; the folder was removed, nothing killed. */
  mismatched: string[];
  warnings: string[];
}

export interface ReapOptions {
  now?: () => number;
}

/**
 * Cleans up after a crashed engine: kills the app process group of every run folder that still
 * has one, then removes the folder. Run folders without a run.json are removed after 1 hour.
 */
export async function reapStaleRuns(home: string, options: ReapOptions = {}): Promise<ReapResult> {
  const now = options.now ?? Date.now;
  const runsRoot = join(home, RUNS_DIR);
  const result: ReapResult = { killed: [], removed: [], skipped: [], mismatched: [], warnings: [] };
  if (!existsSync(runsRoot)) return result;

  for (const entry of readdirSync(runsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const runDir = join(runsRoot, entry.name);
    const runId = entry.name;
    const record = readRunRecord(runDir);

    if (record === null) {
      let ageMs = 0;
      try {
        ageMs = now() - statSync(runDir).mtimeMs;
      } catch {
        continue;
      }
      if (ageMs > ORPHAN_DIR_MAX_AGE_MS) {
        await removeRunWorkspace(home, runDir);
        result.removed.push(runId);
      }
      continue;
    }

    if (record.ownerPid !== undefined && isPidAlive(record.ownerPid)) {
      result.skipped.push(runId);
      continue;
    }

    if (record.pgid > 1 && isGroupAlive(record.pgid)) {
      // While the group exists its id cannot be reused, so if the leader is still there it is
      // ours unless the recorded program name no longer matches (a reused pid).
      const command = await readProcessCommand(record.pid);
      const expected = basename(record.command[0] as string);
      if (command !== null && !command.includes(expected)) {
        result.mismatched.push(runId);
        result.warnings.push(`run ${runId}: pid ${record.pid} is now "${command}", not ${expected}; not killed`);
      } else {
        const tracker = new TreeTracker(record.pid, record.pgid);
        tracker.observe(await listProcesses());
        const killed = await killTree({ tracker });
        result.killed.push(runId);
        result.warnings.push(...killed.warnings.map((warning) => `run ${runId}: ${warning}`));
      }
    }
    await removeRunWorkspace(home, runDir);
    result.removed.push(runId);
  }
  return result;
}
