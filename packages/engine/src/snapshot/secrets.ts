/**
 * The one list of secret-file rules. Capture (pathspecs), export (paths removed from the temp
 * index) and the run harness (fake values) all take their rules from here.
 */

/** Template files: allowed in a snapshot, and the source of the run harness's fake values. */
export const FAKE_ENV_FILES = ['.env.example', '.env.sample', '.env.template'] as const;

const ALLOWED_TEMPLATES: ReadonlySet<string> = new Set(FAKE_ENV_FILES);

/**
 * True when any segment of `relPath` (a "/"-separated path inside the repository) is named
 * `.env` or starts with `.env.`, case-insensitively, unless that segment is an allowed template.
 */
export function isSecretPath(relPath: string): boolean {
  for (const segment of relPath.split('/')) {
    const name = segment.toLowerCase();
    if ((name === '.env' || name.startsWith('.env.')) && !ALLOWED_TEMPLATES.has(name)) return true;
  }
  return false;
}

/**
 * Pathspec patterns (git glob magic, case-insensitive) that cover every path `isSecretPath`
 * accepts: the files themselves and anything inside a folder with such a name. The patterns also
 * match the allowed templates; capture adds those back (TEMPLATE_PATTERNS).
 */
export const SECRET_PATTERNS = ['**/.env', '**/.env.*', '**/.env/**', '**/.env.*/**'] as const;

/** One pattern per allowed template. */
export const TEMPLATE_PATTERNS = FAKE_ENV_FILES.map((name) => `**/${name}`);

const withMagic = (magic: string, patterns: readonly string[]): string[] =>
  patterns.map((pattern) => `:(${magic}glob,icase)${pattern}`);

/** Exclude pathspecs for `git add`. */
export const SECRET_EXCLUDE_PATHSPECS: readonly string[] = withMagic('exclude,', SECRET_PATTERNS);

/** Positive pathspecs that select every candidate secret path (the caller filters with isSecretPath). */
export const SECRET_LIST_PATHSPECS: readonly string[] = withMagic('', SECRET_PATTERNS);

/** One positive pathspec per allowed template, in FAKE_ENV_FILES order. */
export const TEMPLATE_PATHSPECS: readonly string[] = withMagic('', TEMPLATE_PATTERNS);

/** Raised when a secret path is about to enter a snapshot. Nothing is exported. */
export class SecretInSnapshotError extends Error {
  override readonly name = 'SecretInSnapshotError';
  constructor(readonly paths: readonly string[]) {
    super(`refusing to snapshot secret files: ${paths.slice(0, 5).join(', ')}`);
  }
}
