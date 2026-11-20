export {
  DEFAULT_QUIET_MS,
  SettleDetector,
  fsWatcherFactory,
  isIgnoredPath,
  systemClock,
} from './detector.js';
export type {
  Clock,
  FileWatcher,
  SettleDetectorOptions,
  SettleEvent,
  SettleState,
  SettledInfo,
  WatcherFactory,
} from './detector.js';
export { SettleManager } from './manager.js';
export type { SettleManagerOptions } from './manager.js';
