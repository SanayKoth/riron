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
 * `new-failure` and `new-version-fails-to-start` are the v0 finding kinds. `any` matches a finding
 * of any kind (including kinds that do not exist yet) on the entry's probe.
 */
export type ExpectedKind = 'new-failure' | 'new-version-fails-to-start' | 'any';

export interface ExpectedFinding {
  kind: ExpectedKind;
  /** Required for `new-failure` and `any`; forbidden for `new-version-fails-to-start`. */
  probe?: ExpectedProbe;
  /** Free text for people (which request would reveal the bug). Ignored by the scorer. */
  note?: string;
}

export interface CaseExpect {
  outcome: 'finding' | 'no-finding';
  /** Bugs only, at least one. The entries are alternatives. */
  findings?: ExpectedFinding[];
  /** Bugs only: other findings that are also correct, or `"any"`. */
  alsoValid?: ExpectedFinding[] | 'any';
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
  probeId?: string;
  probe?: RunProbeInfo;
  summary: string;
}

export interface RunVerdict {
  probeId: string;
  probe: RunProbeInfo;
  verdict: string;
}

export type RunStatus = 'compared' | 'could-not-verify' | 'new-version-fails-to-start' | 'error';

export interface CaseRun {
  caseId: string;
  /** 1-based. */
  repeat: number;
  status: RunStatus;
  reason?: string;
  findings: RunFinding[];
  verdicts: RunVerdict[];
  timing: { totalMs: number; setupMs: number; diffMs: number; engineMs?: number };
  /** Runner errors (an exception in this case run), or warnings from the engine. */
  errors: string[];
}

export interface RunResults {
  corpusVersion: string;
  engineCommit: string;
  node: string;
  startedAt: string;
  options: { app?: string; case?: string; repeat: number };
  runs: CaseRun[];
}
