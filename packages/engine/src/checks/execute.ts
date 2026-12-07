import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { firstErrorLine } from '../probe/run.js';
import { runCommand } from '../run/command.js';
import type { CommandResult } from '../run/command.js';
import { DepsMissingError, prepareRunWorkspace, removeRunWorkspace } from '../run/workspace.js';
import type { RunWorkspace } from '../run/workspace.js';
import { normalizeText, parseDiagnostics, parseTestReport, runDirsOf } from './normalize.js';
import type { NormalizeContext } from './normalize.js';
import type { DetectedCheck, ProjectChecks, TestCommand } from './scripts.js';
import type { CheckId, CheckMode, CheckResult, TestEntry } from './types.js';

/** What `execute` needs to know about one version of the project. */
export interface SideContext {
  home: string;
  projectRoot: string;
  /** The version's export (a plain-files copy, never written to). */
  exportDir: string;
  detected: ProjectChecks;
  baseEnv?: NodeJS.ProcessEnv;
  memoryLimitMb: number;
  timeouts: Readonly<Record<CheckId, number>>;
  /** The time limit for one check on this version, when it is not the configured one (the new version's adaptive limit). */
  timeoutFor?: (id: CheckId) => number;
  /** Test hooks passed to `runCommand`. */
  clock?: { now?: () => number; tickMs?: number; suspendGapMs?: number };
  signal?: AbortSignal;
}

/**
 * - `whole`: the project's own script, `<packageManager> run <script>`, compared by exit status or diagnostics;
 * - `full`: the whole test suite through the runner's JSON reporter;
 * - `related`: only the tests related to these changed files.
 */
export type RunKind = { kind: 'whole' } | { kind: 'full' } | { kind: 'related'; files: readonly string[] };

/**
 * One run copy of one version. Every check of that version runs in it, one after another, in the
 * fixed order build, typecheck, lint, test, so a test that needs build output or generated code
 * finds it, as it does for the developer. Remove it with `dispose`.
 */
export interface CheckCopy {
  /** Runs one check in the copy. Throws `CheckSetupError` when that check cannot be run at all. */
  run(check: DetectedCheck, kind: RunKind): Promise<CheckResult>;
  /**
   * `test` only: runs just the given failed tests (or, without a JSON reporter, the whole script)
   * once more in the same copy, after the sequence.
   */
  rerunTests(check: DetectedCheck, failed: readonly TestEntry[]): Promise<CheckResult>;
  dispose(): Promise<void>;
}

/** The runner binary of the project, relative to the app root. */
const binPath = (runner: string): string => `node_modules/.bin/${runner}`;
const OUT = '<out>';
const OUTPUT_TAIL_LINES = 200;
const VITEST_SUBCOMMANDS = new Set(['run', 'watch', 'dev', 'related', 'bench', 'typecheck', 'list', 'init']);
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export interface BuiltCommand {
  /** What is executed: the runner binary as an absolute path. */
  argv: string[];
  /** The same with relative paths and `<out>`, for the report and the fingerprint. */
  display: string[];
  /** Where the JSON report is written (inside the run folder, outside the app). */
  reportFile?: string;
}

/** Everything of the script's arguments except a leading subcommand. */
function withoutSubcommand(args: readonly string[]): string[] {
  const first = args[0];
  return first !== undefined && !first.startsWith('-') && VITEST_SUBCOMMANDS.has(first) ? args.slice(1) : [...args];
}

/**
 * The command for a check. `runDir`/`appRoot` are only needed to place the absolute binary and the
 * report; pass `undefined` to build the display form alone (used for the fingerprint).
 */
export function buildCommand(
  detected: ProjectChecks,
  check: DetectedCheck,
  kind: RunKind,
  where: { appRoot: string; reportFile: string } | undefined,
  extra: { files?: readonly string[]; namePattern?: string } = {},
): BuiltCommand {
  const runner: TestCommand | null = check.id === 'test' && kind.kind !== 'whole' ? detected.testCommand : null;
  if (runner === null) {
    const argv = [detected.packageManager, 'run', check.scriptName];
    return { argv, display: argv };
  }
  const bin = where === undefined ? binPath(runner.runner) : join(where.appRoot, binPath(runner.runner));
  const rest = withoutSubcommand(runner.args);
  const out = where?.reportFile ?? OUT;
  const nameFilter = extra.namePattern === undefined ? [] : ['-t', extra.namePattern];
  const tail = (report: string): string[] => {
    if (runner.runner === 'vitest') return ['--reporter=default', '--reporter=json', `--outputFile.json=${report}`, '--passWithNoTests'];
    return ['--json', `--outputFile=${report}`, '--passWithNoTests'];
  };
  const make = (report: string, bin: string): string[] => {
    if (kind.kind === 'related' && extra.files === undefined) {
      return runner.runner === 'vitest'
        ? [bin, 'related', ...kind.files, '--run', ...rest, ...tail(report)]
        : [bin, ...rest, ...tail(report), '--findRelatedTests', ...kind.files];
    }
    if (extra.files !== undefined) {
      return runner.runner === 'vitest'
        ? [bin, 'run', ...extra.files, ...rest, ...nameFilter, ...tail(report)]
        : [bin, ...rest, ...nameFilter, ...tail(report), '--runTestsByPath', ...extra.files];
    }
    return runner.runner === 'vitest' ? [bin, 'run', ...rest, ...tail(report)] : [bin, ...rest, ...tail(report)];
  };
  return {
    argv: make(out, bin),
    display: make(OUT, binPath(runner.runner)),
    ...(where === undefined ? {} : { reportFile: out }),
  };
}

/** The display argv of the full form of a check: what the reference cache is keyed on. */
export function fullDisplayArgv(detected: ProjectChecks, check: DetectedCheck): string[] {
  return buildCommand(detected, check, detected.testCommand !== null && check.id === 'test' ? { kind: 'full' } : { kind: 'whole' }, undefined).display;
}

function readSnapshotKeys(appRoot: string): (file: string, key: string) => boolean {
  const cache = new Map<string, string | null>();
  return (file, key) => {
    const snap = join(appRoot, dirname(file), '__snapshots__', `${file.split('/').pop() ?? file}.snap`);
    let text = cache.get(snap);
    if (text === undefined) {
      try {
        text = readFileSync(snap, 'utf8');
      } catch {
        text = null;
      }
      cache.set(snap, text);
    }
    return text !== null && text.includes(`exports[\`${key}\`]`);
  };
}

/** Turns what a command did into a normalized, storable check result. */
export function buildResult(
  check: DetectedCheck,
  kind: RunKind,
  command: CommandResult,
  display: readonly string[],
  context: { runner: boolean; reportFile?: string; timeoutMs?: number },
): CheckResult {
  const dirs = runDirsOf([command.appRoot, command.runDir]);
  const norm: NormalizeContext = { dirs };
  const notes: string[] = command.warnings.filter((warning) => !warning.startsWith('deps-mismatch'));
  const lines = normalizeText(command.output, norm).split('\n');
  const withoutTrailingBlank = lines.at(-1) === '' ? lines.slice(0, -1) : lines;
  const trimmedTail = withoutTrailingBlank.slice(-OUTPUT_TAIL_LINES);

  let mode: CheckMode = 'status';
  let diagnostics: string[] | undefined;
  let tests: TestEntry[] | undefined;
  if (command.endReason === 'exited') {
    if (check.id === 'test' && context.runner && context.reportFile !== undefined) {
      try {
        const report: unknown = JSON.parse(readFileSync(context.reportFile, 'utf8'));
        const parsed = parseTestReport(report, { ...norm, appRoot: command.appRoot, hasSnapshot: readSnapshotKeys(command.appRoot) });
        if (parsed === null) notes.push('the test runner wrote a JSON report that Riron could not read; compared by exit status');
        else {
          mode = 'tests';
          tests = parsed;
        }
      } catch (error) {
        const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
        notes.push(missing ? 'the test runner wrote no JSON report; compared by exit status' : `the JSON report could not be read: ${(error as Error).message}`);
      }
    } else if (check.id === 'typecheck' || check.id === 'build') {
      const found = parseDiagnostics(lines);
      if (found.length > 0) {
        mode = 'diagnostics';
        diagnostics = found;
      }
    }
  }
  const failureLine =
    tests?.find((test) => test.status === 'failed' && test.failure !== undefined)?.failure ?? firstErrorLine(trimmedTail);
  return {
    checkId: check.id,
    scriptName: check.scriptName,
    scriptText: check.scriptText,
    argv: [...display],
    mode,
    scope: kind.kind === 'related' ? 'related' : 'full',
    endReason: command.endReason,
    exitCode: command.exitCode,
    signal: command.signal,
    durationMs: command.durationMs,
    ...(context.timeoutMs === undefined ? {} : { timeoutMs: context.timeoutMs }),
    ...(command.suspendedMs > 0 ? { suspendedMs: command.suspendedMs } : {}),
    peakRssMb: command.peakRssMb,
    ...(diagnostics === undefined ? {} : { diagnostics }),
    ...(tests === undefined ? {} : { tests }),
    outputTail: trimmedTail,
    ...(failureLine === undefined ? {} : { firstErrorLine: failureLine }),
    notes,
  };
}

export class CheckSetupError extends Error {
  override readonly name = 'CheckSetupError';
}

/**
 * Makes the version's run copy (an APFS clone of the export plus the project's node_modules;
 * build outputs and caches land in the copy only). Throws `CheckSetupError` when there is no
 * node_modules to clone.
 */
export async function openCopy(side: SideContext): Promise<CheckCopy> {
  let workspace: RunWorkspace;
  try {
    workspace = await prepareRunWorkspace({ home: side.home, exportDir: side.exportDir, projectRoot: side.projectRoot });
  } catch (error) {
    if (error instanceof DepsMissingError) throw new CheckSetupError(error.message);
    throw error;
  }
  let counter = 0;
  const runnerOf = (check: DetectedCheck, kind: RunKind): TestCommand | null => (check.id === 'test' && kind.kind !== 'whole' ? side.detected.testCommand : null);

  const execute = async (
    check: DetectedCheck,
    kind: RunKind,
    extra: { files?: readonly string[]; namePattern?: string } = {},
  ): Promise<CheckResult> => {
    const runner = runnerOf(check, kind);
    if (runner !== null && !existsSync(join(workspace.appRoot, binPath(runner.runner)))) {
      throw new CheckSetupError(`${binPath(runner.runner)} does not exist in the project; ${runner.runner} is not installed`);
    }
    counter += 1;
    const reportFile = join(workspace.runDir, `riron-report-${counter}.json`);
    const built = buildCommand(side.detected, check, kind, { appRoot: workspace.appRoot, reportFile }, extra);
    const timeoutMs = side.timeoutFor?.(check.id) ?? side.timeouts[check.id];
    let command: CommandResult;
    try {
      command = await runCommand({
        home: side.home,
        workspace,
        command: built.argv,
        timeoutMs,
        memoryLimitMb: side.memoryLimitMb,
        ...side.clock,
        ...(side.baseEnv === undefined ? {} : { baseEnv: side.baseEnv }),
        ...(side.signal === undefined ? {} : { signal: side.signal }),
      });
    } catch (error) {
      if ((error as Error).message === 'interrupted') throw error;
      throw new CheckSetupError((error as Error).message);
    }
    return buildResult(check, kind, command, built.display, {
      runner: runner !== null,
      timeoutMs,
      ...(built.reportFile === undefined ? {} : { reportFile: built.reportFile }),
    });
  };

  return {
    run: (check, kind) => execute(check, kind),
    rerunTests: (check, failed) => {
      const runner = side.detected.testCommand;
      if (runner === null) return execute(check, { kind: 'whole' });
      const names = failed.filter((test) => !test.fileFailure).map((test) => escapeRegExp(test.name));
      const files = [...new Set(failed.map((test) => test.file))];
      return execute(
        check,
        { kind: 'full' },
        { files, ...(names.length > 0 && names.length === failed.length ? { namePattern: `^(?:${names.join('|')})$` } : {}) },
      );
    },
    dispose: async () => {
      await removeRunWorkspace(side.home, workspace.runDir).catch(() => undefined);
    },
  };
}
