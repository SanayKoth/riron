import { describe, expect, it } from 'vitest';
import { normalizeHookEvent } from '../../src/server/events.js';

const submit = { hook_event_name: 'UserPromptSubmit', session_id: 's1', cwd: '/p' };

describe('normalizeHookEvent: promptId', () => {
  it('10a. reads prompt_id into promptId', () => {
    expect(normalizeHookEvent({ ...submit, prompt_id: 'prompt-123' })).toEqual({
      kind: 'prompt-submit',
      hookEventName: 'UserPromptSubmit',
      sessionId: 's1',
      promptId: 'prompt-123',
      cwd: '/p',
    });
  });

  it('10b. leaves promptId out when prompt_id is missing, empty or not a string', () => {
    for (const prompt_id of [undefined, '', 7, null, {}]) {
      const event = normalizeHookEvent({ ...submit, prompt_id });
      expect(event).not.toBeNull();
      expect('promptId' in (event as object)).toBe(false);
    }
  });
});
