export const HOOK_EVENTS = ['Stop', 'SubagentStop', 'UserPromptSubmit'] as const;
export const HOOK_TIMEOUT_SECONDS = 5;

export interface HooksConfigInput {
  /** The node binary that will run the forwarder. */
  execPath: string;
  /** Absolute path of riron-hook.ts. */
  hookPath: string;
  /** Passed as `--home` when set. */
  home?: string;
}

/** Builds the `hooks` settings object that registers the forwarder. */
export function buildHooksConfig(input: HooksConfigInput) {
  const args = ['--no-warnings', input.hookPath];
  if (input.home !== undefined && input.home !== '') args.push('--home', input.home);
  const entry = { type: 'command', command: input.execPath, args, timeout: HOOK_TIMEOUT_SECONDS };
  return {
    hooks: Object.fromEntries(HOOK_EVENTS.map((name) => [name, [{ hooks: [{ ...entry, args: [...args] }] }]])),
  };
}
