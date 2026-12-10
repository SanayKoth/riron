import type { Recipe } from '../run/recipe.js';

/** Allowed values of the four case tags. */
export const SEVERITIES = ['high', 'medium', 'low'] as const;
export const CATEGORIES = ['crash', 'hang', 'startup', 'wrong-result', 'input-handling', 'data-integrity'] as const;
export const LAYERS = ['route', 'middleware', 'data', 'startup', 'cli'] as const;
export const PROBE_TYPES = ['generated-http', 'generated-cli', 'startup', 'needs-custom-probe'] as const;

export const TAG_VALUES = {
  severity: SEVERITIES,
  category: CATEGORIES,
  layer: LAYERS,
  probeType: PROBE_TYPES,
} as const;
export type TagName = keyof typeof TAG_VALUES;
export const TAG_NAMES = Object.keys(TAG_VALUES) as TagName[];

export type CaseTags = { [K in TagName]: (typeof TAG_VALUES)[K][number] };

export type ExpectedProbe =
  | { kind: 'http'; method: string; path: string }
  | { kind: 'cli'; bin: string; args: string[] };

/**
 * `new-failure` and `new-version-fails-to-start` are the v0 finding kinds; `check-regression` is
 * the fast-check kind (Task 7). `any` matches a finding of any kind (including kinds that do not
 * exist yet) on the entry's probe.
 */
export type ExpectedKind = 'new-failure' | 'new-version-fails-to-start' | 'check-regression' | 'any';

/** The test-weakening signals a case may expect the report to carry (Task 7, section 3c). */
export const SIGNAL_NAMES = [
  'build-script-changed',
  'typecheck-script-changed',
  'lint-script-changed',
  'test-script-changed',
  'removed-tests',
  'newly-skipped',
] as const;
export type SignalName = (typeof SIGNAL_NAMES)[number];

export interface ExpectedFinding {
  kind: ExpectedKind;
  /** Required for `new-failure` and `any`; forbidden for `new-version-fails-to-start` and `check-regression`. */
  probe?: ExpectedProbe;
  /** `check-regression` only: the finding must list this check (`build`, `typecheck`, `lint` or `test`). */
  check?: string;
  /** `check-regression` with `check: "test"` only: the full name of the test that must be among the failing tests (`ts-utils`). */
  test?: string;
  /** Free text for people (which request would reveal the bug). Ignored by the scorer. */
  note?: string;
}

export interface CaseExpect {
  /**
   * `could-not-verify` (clean cases only, with `checks`): the inspection as a whole is could-not-verify,
   * for example a dependency-change turn, where the probe stage cannot run but the fast checks can.
   */
  outcome: 'finding' | 'no-finding' | 'could-not-verify';
  /** The status the report's `checks` section must have (Task 7d), for example `ran`. A mismatch is reported by the scorer. */
  checks?: { status: 'ran' | 'could-not-verify' | 'skipped' };
  /** Bugs only, at least one. The entries are alternatives. */
  findings?: ExpectedFinding[];
  /** Bugs only: other findings that are also correct, or `"any"`. */
  alsoValid?: ExpectedFinding[] | 'any';
  /** Signals the report must carry (every one of them), checked in addition to the findings. */
  signals?: SignalName[];
}

export interface EvalCase {
  /** `<app>/<folder>` */
  id: string;
  app: string;
  type: 'bug' | 'clean';
  description: string;
  expect: CaseExpect;
  /** Bugs only. */
  tags?: CaseTags;
  /**
   * Task 7d: the patch changes the dependencies (package.json and the lockfile). `installed`: the eval
   * then does what an agent does, an install (`npm ci --ignore-scripts`, into an eval-owned folder);
   * `not-installed`: it does not. Either way the reference's results are cached first, as an earlier
   * turn would have done.
   */
  dependencyChange?: 'installed' | 'not-installed';
}

export interface CorpusApp {
  name: string;
  /** Relative to the corpus folder. */
  dir: string;
  recipe: Recipe;
}

export interface CorpusFile {
  version: string;
  apps: CorpusApp[];
}

/** A case plus where its files are. */
export interface LoadedCase extends EvalCase {
  /** Absolute folder of the case. */
  dir: string;
  /** Absolute path of change.patch, or null for the baseline. */
  patchPath: string | null;
}

export interface LoadedCorpus extends CorpusFile {
  /** Absolute path of the corpus folder (`evals/`). */
  rootDir: string;
  cases: LoadedCase[];
}

// ---------- raw results ----------

export type RunProbeInfo =
  | {
      description: string;
      kind: 'http';
      method: string;
      /** The probe's route template, as generated (may hold `:param` segments). */
      path: string;
      /** The concrete path sent: `path` with each `:param` replaced by its value from `report.bindings`. Still a template when no binding was recorded. */
      sentPath: string;
    }
  | { description: string; kind: 'cli'; bin: string; args: string[] };

export interface RunFinding {
  /** The engine's finding kind, kept as a plain string so kinds added later are carried through. */
  kind: string;
  /** `check-regression` findings: the checks they list. */
  checks?: string[];
  /** `check-regression` findings: the new failing items (`<file>::<full test name>` for tests). */
  items?: string[];
  probeId?: string;
  probe?: RunProbeInfo;
  summary: string;
}

export interface RunVerdict {
  probeId: string;
  probe: RunProbeInfo;
  verdict: string;
}

/** The new version's app ended during probing with probes remaining (see the engine's `Restart`). */
export interface RunRestart {
  /** The probe during which the app ended. */
  endedDuring: string;
  /** `restarted`, `cap-reached`, `restart-failed` or `reference-restart-failed`. */
  outcome: string;
  number?: number;
  probesRun: number;
  /** Probes given the verdict `not-run` because of this stop (never findings). */
  probesNotRun: number;
}

export type RunStatus = 'compared' | 'could-not-verify' | 'new-version-fails-to-start' | 'skipped' | 'error';

/** What the fast checks of one case run did (absent when they were off). */
export interface RunChecks {
  /** `ran`, `skipped` (documentation-only) or `could-not-verify`. */
  status: string;
  reason?: string;
  /** From the start of the inspection to the end of the fast checks, in ms. */
  latencyMs: number;
  /** Reference check results served from the cache, over all that were needed. */
  cache: { hits: number; needed: number };
  perCheck: { id: string; verdict: string; referenceMs: number; nextMs: number; referenceCached: boolean; relatedTests?: number }[];
  /** Signal kinds the report carries. */
  signals: string[];
  probesSkipped?: string;
  /** A dependency-change turn: whether node_modules was verified to match the new lockfile. */
  dependencies?: { verified: boolean; manager: string; reason?: string };
}

/** The findings the probe stage alone gives for a case whose probes were skipped by a fast-check failure (a shadow run, eval only). */
export interface ProbeShadow {
  status: string;
  findings: RunFinding[];
}

export interface CaseRun {
  caseId: string;
  /** 1-based. */
  repeat: number;
  status: RunStatus;
  reason?: string;
  findings: RunFinding[];
  verdicts: RunVerdict[];
  /** Only when the new version's app ended during probing with probes remaining. */
  restarts?: RunRestart[];
  timing: { totalMs: number; setupMs: number; diffMs: number; engineMs?: number };
  checks?: RunChecks;
  /** Only when the fast checks skipped the probe stage: what the probe stage alone finds on the same change. */
  probeShadow?: ProbeShadow;
  /** Runner errors (an exception in this case run), or warnings from the engine. */
  errors: string[];
}

export interface RunResults {
  corpusVersion: string;
  engineCommit: string;
  node: string;
  startedAt: string;
  options: { app?: string; case?: string; repeat: number; checks?: boolean };
  runs: CaseRun[];
}
