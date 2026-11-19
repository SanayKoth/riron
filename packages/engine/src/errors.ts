/** Thrown when the given path is not inside a git working tree. */
export class NotAGitRepoError extends Error {
  override readonly name = 'NotAGitRepoError';
  constructor(
    readonly path: string,
    detail?: string,
  ) {
    super(`Not a git repository: ${path}${detail ? ` (${detail})` : ''}`);
  }
}

/** Thrown when a git invocation exits non-zero (or cannot be run at all). */
export class GitCommandError extends Error {
  override readonly name = 'GitCommandError';
  constructor(
    readonly args: readonly string[],
    readonly exitCode: number | null,
    readonly stderr: string,
    readonly timedOut: boolean,
    cause?: unknown,
  ) {
    const reason = timedOut
      ? 'timed out'
      : exitCode === null
        ? 'could not be started'
        : `exited with code ${exitCode}`;
    super(`git ${args.join(' ')} ${reason}${stderr.trim() ? `: ${stderr.trim()}` : ''}`, {
      cause,
    });
  }
}

/** Thrown when an export destination is unsafe or unusable. Nothing is written. */
export class ExportDestinationError extends Error {
  override readonly name = 'ExportDestinationError';
  constructor(
    readonly destDir: string,
    reason: string,
  ) {
    super(`Cannot export to ${destDir}: ${reason}`);
  }
}
