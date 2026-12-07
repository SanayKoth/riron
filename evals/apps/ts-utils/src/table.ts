import type { Summary } from './stats.ts';

/** The text table the `stats` command prints. */
export function formatSummary(summary: Summary): string {
  const rows: [string, string][] = [
    ['count', String(summary.count)],
    ['mean', summary.mean.toFixed(2)],
    ['median', summary.median.toFixed(2)],
    ['min', String(summary.min)],
    ['max', String(summary.max)],
  ];
  return rows.map(([name, value]) => `${name.padEnd(8)}${value}`).join('\n');
}
