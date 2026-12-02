export const MCP_SERVER_NAME = 'riron';
/** The optional permission rule that lets Claude Code call every Riron MCP tool without asking. */
export const MCP_ALLOW_RULE = `mcp__${MCP_SERVER_NAME}__*`;

export interface McpAddInput {
  /** The node binary that will run the server. */
  execPath: string;
  /** Absolute path of riron-mcp.ts. */
  serverPath: string;
  /** Passed as `--env RIRON_HOME=...` when set. */
  home?: string;
}

/** The argument list of `claude mcp add` for the user to run themselves. Riron never runs it. */
export function buildMcpAddArgs(input: McpAddInput): string[] {
  const env = input.home !== undefined && input.home !== '' ? ['--env', `RIRON_HOME=${input.home}`] : [];
  return ['mcp', 'add', '--transport', 'stdio', '--scope', 'local', ...env, MCP_SERVER_NAME, '--', input.execPath, '--no-warnings', input.serverPath];
}

/** Quotes one argument for a POSIX shell, only when it needs it. */
export function shellQuote(arg: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function buildMcpAddCommand(input: McpAddInput): string {
  return ['claude', ...buildMcpAddArgs(input)].map(shellQuote).join(' ');
}
