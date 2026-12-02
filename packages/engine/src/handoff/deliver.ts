import { realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { HANDOFF_DIR } from '../home/index.js';
import { appendDelivery, isDelivered, listProjectDirs, listRecords, readDeliveries } from './store.js';
import type { HandoffRecord } from './store.js';

/** Path B: the most additionalContext one prompt gets, below Claude Code's 10,000-character limit. */
export const PROMPT_TOTAL_CAP = 9000;
const SEPARATOR = '\n\n';

export function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function realOrSame(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export interface PromptDeliveryOptions {
  home: string;
  /** The `cwd` of the UserPromptSubmit event. */
  cwd: string;
  sessionId?: string;
  promptId?: string;
  now?: Date;
  log?: (line: string) => void;
}

/**
 * Looks for accepted `via: "prompt"` records whose project contains `cwd` and that the log does
 * not yet show as delivered via prompt, records each delivery, and returns the text to inject
 * (or undefined). Synchronous on purpose: one prompt-submit is handled completely before the next
 * starts, so two prompts can never both deliver the same record. Only the engine writes `prompt`
 * lines. A local file read, no inspection work.
 */
export function collectPromptContext(options: PromptDeliveryOptions): string | undefined {
  const log = options.log ?? (() => {});
  const cwd = realOrSame(options.cwd);
  const pending: Array<{ record: HandoffRecord; projectDir: string }> = [];
  for (const [, projectDir] of listProjectDirs(join(options.home, HANDOFF_DIR))) {
    const candidates = listRecords(projectDir, log).filter(
      (record) => record.state === 'accepted' && record.via === 'prompt' && isInside(cwd, realOrSame(record.projectRoot)),
    );
    if (candidates.length === 0) continue;
    const deliveries = readDeliveries(projectDir, log);
    for (const record of candidates) {
      if (!isDelivered(deliveries, record)) pending.push({ record, projectDir });
    }
  }
  pending.sort((a, b) => a.record.createdAt.localeCompare(b.record.createdAt) || a.record.id.localeCompare(b.record.id));

  const parts: string[] = [];
  let total = 0;
  for (const { record, projectDir } of pending) {
    const added = (parts.length === 0 ? 0 : SEPARATOR.length) + record.text.length;
    if (total + added > PROMPT_TOTAL_CAP) break; // waits for the next prompt, in order
    try {
      // Recorded before the answer is sent: "delivered" means handed to the forwarder, not seen.
      appendDelivery(projectDir, {
        handoffId: record.id,
        via: 'prompt',
        at: (options.now ?? new Date()).toISOString(),
        ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
        ...(options.promptId === undefined ? {} : { promptId: options.promptId }),
      });
    } catch (error) {
      log(`could not record the delivery of ${record.id}, not sending it: ${error instanceof Error ? error.message : String(error)}`);
      break;
    }
    parts.push(record.text);
    total += added;
    log(`delivered ${record.id} to session ${options.sessionId ?? '-'} via prompt`);
  }
  return parts.length === 0 ? undefined : parts.join(SEPARATOR);
}
