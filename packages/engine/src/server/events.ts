export type HookEventKind = 'stop' | 'subagent-stop' | 'prompt-submit' | 'other';

/** A hook payload reduced to the fields Riron uses. Every field but the name is optional. */
export interface HookEvent {
  kind: HookEventKind;
  /** The original `hook_event_name`, e.g. "StopFailure". */
  hookEventName: string;
  sessionId?: string;
  /** The `prompt_id` common input field, when Claude Code sends one. */
  promptId?: string;
  cwd?: string;
  transcriptPath?: string;
  stopHookActive?: boolean;
  lastAssistantMessage?: string;
  agentType?: string;
}

function kindOf(name: string): HookEventKind {
  switch (name) {
    case 'Stop':
      return 'stop';
    case 'SubagentStop':
      return 'subagent-stop';
    case 'UserPromptSubmit':
      return 'prompt-submit';
    default:
      return 'other';
  }
}

/**
 * Defensively normalizes a parsed JSON payload. Returns null when it is not an object or has
 * no string `hook_event_name`. Optional fields of the wrong type are dropped; unknown fields
 * are ignored.
 */
export function normalizeHookEvent(payload: unknown): HookEvent | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const raw = payload as Record<string, unknown>;
  const name = raw.hook_event_name;
  if (typeof name !== 'string') return null;

  const event: HookEvent = { kind: kindOf(name), hookEventName: name };
  if (typeof raw.session_id === 'string') event.sessionId = raw.session_id;
  if (typeof raw.prompt_id === 'string' && raw.prompt_id !== '') event.promptId = raw.prompt_id;
  if (typeof raw.cwd === 'string') event.cwd = raw.cwd;
  if (typeof raw.transcript_path === 'string') event.transcriptPath = raw.transcript_path;
  if (typeof raw.stop_hook_active === 'boolean') event.stopHookActive = raw.stop_hook_active;
  if (typeof raw.last_assistant_message === 'string') {
    event.lastAssistantMessage = raw.last_assistant_message;
  }
  if (typeof raw.agent_type === 'string') event.agentType = raw.agent_type;
  return event;
}
