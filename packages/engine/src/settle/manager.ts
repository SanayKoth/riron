import { runGit } from '../git/run.js';
import type { HookEvent } from '../server/events.js';
import { SettleDetector } from './detector.js';
import type { Clock, SettleEvent, WatcherFactory } from './detector.js';

export interface SettleManagerOptions {
  quietMs?: number;
  clock?: Clock;
  watcherFactory?: WatcherFactory;
  onEvent: (event: SettleEvent) => void;
  onLog?: (message: string) => void;
}

/** Routes hook events to one SettleDetector per project (git top-level) root. */
export class SettleManager {
  private readonly detectors = new Map<string, SettleDetector>();
  private readonly options: SettleManagerOptions;
  private readonly log: (message: string) => void;
  /** Events are handled strictly in arrival order, even though root resolution is async. */
  private queue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(options: SettleManagerOptions) {
    this.options = options;
    this.log = options.onLog ?? (() => {});
  }

  /** Queues `event`; the returned promise resolves once it has been fully handled. */
  handle(event: HookEvent): Promise<void> {
    const run = this.queue.then(() => this.process(event));
    this.queue = run.catch((error: unknown) => {
      this.log(`failed to handle ${event.hookEventName} event: ${describe(error)}`);
    });
    return this.queue;
  }

  /** Closes every watcher and timer. Later events are ignored. */
  dispose(): void {
    this.disposed = true;
    for (const detector of this.detectors.values()) detector.dispose();
    this.detectors.clear();
  }

  private async process(event: HookEvent): Promise<void> {
    if (this.disposed) return;
    if (event.kind === 'subagent-stop' || event.kind === 'other') {
      this.log(`ignoring ${event.hookEventName} (does not change settle state)`);
      return;
    }
    if (event.cwd === undefined) {
      this.log(`ignoring ${event.hookEventName} event without cwd`);
      return;
    }
    const root = await this.resolveRoot(event.cwd);
    if (root === null || this.disposed) return;

    if (event.kind === 'stop') {
      this.detectorFor(root).stop(event.sessionId);
    } else {
      this.detectors.get(root)?.promptSubmit();
    }
  }

  private detectorFor(root: string): SettleDetector {
    let detector = this.detectors.get(root);
    if (detector === undefined) {
      detector = new SettleDetector({
        projectRoot: root,
        quietMs: this.options.quietMs,
        clock: this.options.clock,
        watcherFactory: this.options.watcherFactory,
        onEvent: this.options.onEvent,
        onLog: this.log,
      });
      this.detectors.set(root, detector);
    }
    return detector;
  }

  private async resolveRoot(cwd: string): Promise<string | null> {
    try {
      const { stdout } = await runGit(['rev-parse', '--show-toplevel'], { cwd });
      const root = stdout.replace(/\r?\n$/, '');
      if (root !== '') return root;
    } catch (error) {
      this.log(`ignoring event: ${cwd} is not in a git repository (${describe(error)})`);
      return null;
    }
    this.log(`ignoring event: git reported no top-level for ${cwd}`);
    return null;
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
