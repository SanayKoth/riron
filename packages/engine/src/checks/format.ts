import { secondsText } from './compare.js';
import type { CheckReportEntry, ChecksSection, ResultSummary } from './types.js';

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

/** `1.5 s + 1.6 s` for a check that ran more than once: how much of the time came from each run. */
function attemptsText(summary: ResultSummary): string {
  const attempts = summary.attempts ?? [];
  const part = (attempt: (typeof attempts)[number]): string => `${attempt.purpose} ${seconds(attempt.durationMs)}${attempt.suspendedMs === undefined ? '' : `, slept ${Math.round(attempt.suspendedMs / 1000)} s`}`;
  return attempts.length < 2 ? '' : ` (${attempts.map(part).join(' + ')})`;
}

function timing(label: string, summary: ResultSummary | undefined): string | undefined {
  if (summary === undefined) return undefined;
  const limit = summary.timeoutMs === undefined ? '' : `, limit ${secondsText(summary.timeoutMs)}`;
  if (summary.cached) return `${label} cached (took ${seconds(summary.durationMs)} when it ran, peak ${summary.peakRssMb} MB)`;
  const asleep = summary.suspendedMs === undefined ? '' : `, machine slept ${Math.round(summary.suspendedMs / 1000)} s`;
  return `${label} ${seconds(summary.durationMs)}${attemptsText(summary)}, peak ${summary.peakRssMb} MB${limit}${asleep}`;
}

/** The one-line summary of a check, for example `typecheck: new-failure (2 new errors)`. */
export function checkLine(entry: CheckReportEntry): string {
  const parts: string[] = [];
  // A hang's detail already names the reference's duration.
  if (entry.reference?.cached === true && !entry.detail.startsWith('hang:')) parts.push('cached reference');
  if (entry.detail !== '') parts.push(entry.detail);
  return `${entry.id}: ${entry.verdict}${parts.length === 0 ? '' : ` (${parts.join(', ')})`}`;
}

/** The lines the CLI prints for the `checks` section: one per check, then notes, the test-weakening signals and the timings. */
export function formatChecks(section: ChecksSection): string[] {
  const lines: string[] = [];
  if (section.status === 'skipped') {
    lines.push(`checks: skipped: ${section.reason ?? 'nothing to check'}`);
    return lines;
  }
  if (section.status === 'could-not-verify') lines.push(`checks: could not verify: ${section.reason ?? 'unknown reason'}`);
  const deps = section.dependencies;
  if (deps !== undefined) {
    lines.push(
      deps.verified
        ? `dependencies: changed; node_modules matches the new lockfile (${deps.manager}, ${deps.entries ?? 0} entries, ${deps.ms ?? 0} ms); reference results come only from the cache`
        : `dependencies: changed; node_modules not verified (${deps.manager}): ${deps.reason ?? 'unknown reason'}`,
    );
  }
  const { changed } = section;
  lines.push(`changed files: ${changed.added} added, ${changed.modified} modified, ${changed.deleted} deleted`);
  for (const entry of section.checks) {
    lines.push(checkLine(entry));
    if (entry.verdict === 'absent') continue;
    const times = [timing('reference', entry.reference), timing('new', entry.next)].filter((part): part is string => part !== undefined);
    if (times.length > 0) lines.push(`    ${times.join('; ')}`);
    if (entry.verdict === 'new-failure') {
      for (const item of entry.newItems.slice(0, 5)) lines.push(`    new: ${item}`);
      if (entry.newItems.length > 5) lines.push(`    ... and ${entry.newItems.length - 5} more`);
      if (entry.firstErrorLine !== undefined) lines.push(`    error: ${entry.firstErrorLine.replace(/\r?\n/g, '\\n')}`);
    }
    if (entry.flake !== undefined) {
      const rerun = entry.flake.rerunEndReason === 'exited' ? (entry.flake.failedAgain.length === 0 ? 'all passed' : `still failing: ${entry.flake.failedAgain.join(', ')}`) : `did not finish (${entry.flake.rerunEndReason})`;
      const limit = entry.flake.rerunTimeoutMs === undefined ? '' : `, limit ${secondsText(entry.flake.rerunTimeoutMs)} each`;
      const asleep = [
        entry.flake.firstSuspendedMs === undefined ? '' : `, first run slept ${Math.round(entry.flake.firstSuspendedMs / 1000)} s`,
        entry.flake.rerunSuspendedMs === undefined ? '' : `, re-run slept ${Math.round(entry.flake.rerunSuspendedMs / 1000)} s`,
      ].join('');
      lines.push(`    flake guard: failed ${entry.flake.failedFirst.join(', ')}; on re-run ${rerun} (first run ${seconds(entry.flake.firstRunMs)}, re-run ${seconds(entry.flake.rerunMs)}${limit}${asleep})`);
    }
    for (const note of entry.notes) lines.push(`    note: ${note}`);
    for (const signal of entry.signals) {
      lines.push(`    signal: ${signal.message}`);
      for (const name of signal.names?.slice(0, 5) ?? []) lines.push(`      ${name}`);
    }
    if (entry.reason !== undefined && entry.verdict === 'could-not-verify') lines.push(`    reason: ${entry.reason}`);
  }
  const rate = section.cache.ratePercent === null ? 'n/a' : `${section.cache.hits}/${section.cache.needed}`;
  lines.push(
    `checks: reference cache ${rate}; reference ${seconds(section.timing.referenceMs)}, new ${seconds(section.timing.nextMs)}` +
      (section.timing.latencyMs === undefined ? '' : `; ${seconds(section.timing.latencyMs)} from the start of the inspection to the check result`),
  );
  for (const warning of section.warnings) lines.push(`warning: ${warning}`);
  return lines;
}

/** 1 when a check has a suspected finding, 2 when nothing was verified for a check, 0 otherwise. */
export function exitCodeForChecks(section: ChecksSection | undefined, findings: number): 0 | 1 | 2 {
  if (findings > 0) return 1;
  if (section === undefined || section.status === 'skipped') return 0;
  if (section.status === 'could-not-verify') return 2;
  return section.checks.some((entry) => entry.verdict === 'could-not-verify') ? 2 : 0;
}
