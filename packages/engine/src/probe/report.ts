import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { ProbeNoise, ProbeResult, Verdict } from './compare.js';
import type { Probe } from './format.js';
import type { Binding, Observation } from './run.js';
import type { ChecksSection } from '../checks/types.js';

export const INSPECTIONS_DIR = 'inspections';
export const KEEP_INSPECTIONS = 20;
export const INSPECTION_NAME = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/;

export type ReportStatus = 'compared' | 'could-not-verify' | 'new-version-fails-to-start' | 'skipped';
export type RunName =
  | 'reference-a'
  | 'reference-b'
  | 'new'
  | 'new-restart-1'
  | 'new-restart-2'
  | 'reference-restart-1'
  | 'reference-restart-2';

/** At most this many restart points per inspection (each is a new start plus a fresh reference start). */
export const MAX_RESTARTS = 2;

/** What happened after the new version's app ended during a probe, while probes remained. */
export interface Restart {
  /** The probe during which the new version's app ended. */
  endedDuring: string;
  outcome: 'restarted' | 'cap-reached' | 'restart-failed' | 'reference-restart-failed';
  /** 1-based; absent when the cap was reached (no restart was attempted). */
  number?: number;
  cap: number;
  /** Probes run on the restarted app (the one that ended again included); 0 unless restarted. */
  probesRun: number;
  /** Probes that were not run because of this stop. */
  probesNotRun: number;
  /** Why not (the start status), for the two failed outcomes. */
  reason?: string;
}

/** A suspected finding. Never "confirmed": only the gate (Task 10) can confirm. */
export interface Finding {
  kind: 'new-failure' | 'new-version-fails-to-start' | 'check-regression';
  evidenceLevel: 'differential probe' | 'fast check';
  label: 'suspected';
  summary: string;
  probeId?: string;
  probe?: Probe;
  evidence: Record<string, unknown>;
}

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`;

/** One line about what happened when the new version's app ended during probing. */
export function describeRestart(restart: Restart, label: string): string {
  const ended = `the new version's app ended during ${label}`;
  switch (restart.outcome) {
    case 'restarted':
      return `${ended}; restarted (${restart.number} of ${restart.cap}); ${plural(restart.probesRun, 'more probe')} ran`;
    case 'cap-reached':
      return `${ended}; not restarted (the limit of ${restart.cap} restarts is reached); ${plural(restart.probesNotRun, 'probe')} not run`;
    case 'restart-failed':
      return `${ended}; restart ${restart.number} of ${restart.cap} failed (${restart.reason ?? 'unknown'}); ${plural(restart.probesNotRun, 'probe')} not run`;
    case 'reference-restart-failed':
      return `${ended}; the fresh reference for restart ${restart.number} of ${restart.cap} failed to start (${restart.reason ?? 'unknown'}); ${plural(restart.probesNotRun, 'probe')} not run`;
  }
}

export interface RunStart {
  name: RunName;
  status: string;
  runId: string;
  port: number;
  /** Pid of the app's main process (0 if it never started). It is gone when the report is written. */
  pid: number;
  reason?: string;
  exitCode?: number | null;
  signal?: string | null;
  logTail?: string;
  warnings: string[];
  /** Time the machine was suspended (asleep) while the app started; only present when above 0. */
  suspendedMs?: number;
}

export interface RunTiming {
  name: RunName;
  startMs: number;
  probeMs: number;
  stopMs: number;
  totalMs: number;
}

export interface Report {
  status: ReportStatus;
  reason?: string;
  reference: { rev: string; treeId: string; exportDir: string };
  next: { treeId: string; exportDir: string };
  findings: Finding[];
  results: { probeId: string; probe: Probe; verdict: Verdict; details: ProbeResult['details'] }[];
  bindings: Binding[];
  coverage: { probes: number; byVerdict: Partial<Record<Verdict, number>>; referenceNotFound: number };
  timing: { runs: RunTiming[]; totalMs: number };
  noiseSummary: { probesWithNoise: number; noise: ProbeNoise[] };
  discovery: { routes: number; pages: number; bins: number };
  runs: RunStart[];
  /** Present only when the new version's app ended during probing with probes remaining. */
  restarts?: Restart[];
  warnings: string[];
  /** The fast checks of Task 7 (absent when they were turned off). */
  checks?: ChecksSection;
  /** Why the probe stage did not run (for example `fast-check failure`). */
  probesSkipped?: string;
}

export interface RunObservations {
  name: RunName;
  observations: Observation[];
}

/** 0: compared with no suspected findings (`changed` alone is still 0). 1: a suspected finding. 2: could not verify. */
export function exitCodeFor(report: Pick<Report, 'status' | 'findings'>): 0 | 1 | 2 {
  if (report.status === 'could-not-verify') return 2;
  return report.findings.length > 0 ? 1 : 0;
}

/** `YYYYMMDDTHHMMSSZ-<8 hex>`: no colons, so it is a legal file name everywhere. */
export function inspectionName(now: Date = new Date(), random: string = randomBytes(4).toString('hex')): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `${stamp}-${random}`;
}

export interface WrittenReport {
  dir: string;
  reportPath: string;
  warnings: string[];
}

/**
 * Deletes all but the newest `keep` inspection folders directly inside `projectDir` (newest by
 * name, since the timestamp prefix sorts by time). Only folders whose names match the
 * inspection pattern are touched; `protect` is never deleted. Errors become warnings.
 */
export async function applyRetention(projectDir: string, protect: string, keep: number = KEEP_INSPECTIONS): Promise<string[]> {
  const warnings: string[] = [];
  let names: string[];
  try {
    names = await readdir(projectDir);
  } catch (error) {
    return [`could not list ${projectDir}: ${(error as Error).message}`];
  }
  const folders: string[] = [];
  for (const name of names) {
    if (!INSPECTION_NAME.test(name)) continue;
    try {
      if ((await lstat(join(projectDir, name))).isDirectory()) folders.push(name);
    } catch {
      /* gone already */
    }
  }
  folders.sort();
  for (const name of folders.slice(0, Math.max(0, folders.length - keep))) {
    if (name === protect) continue;
    try {
      await rm(join(projectDir, name), { recursive: true, force: true });
    } catch (error) {
      warnings.push(`could not delete the old inspection ${name}: ${(error as Error).message}`);
    }
  }
  return warnings;
}

/**
 * Writes `report.json`, `probes.json` and `observations/<run>.json` into a new folder
 * `<home>/inspections/<project>/<name>/`, then applies the retention rule.
 */
export async function writeInspection(options: {
  home: string;
  projectName: string;
  report: Report;
  probes: readonly Probe[];
  observations: readonly RunObservations[];
  now?: Date;
  keep?: number;
}): Promise<WrittenReport> {
  const projectDir = join(resolve(options.home), INSPECTIONS_DIR, options.projectName);
  const name = inspectionName(options.now);
  const dir = join(projectDir, name);
  await mkdir(join(dir, 'observations'), { recursive: true });
  const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
  const reportPath = join(dir, 'report.json');
  await writeFile(reportPath, json(options.report));
  await writeFile(join(dir, 'probes.json'), json(options.probes));
  for (const run of options.observations) await writeFile(join(dir, 'observations', `${run.name}.json`), json(run.observations));
  const warnings = await applyRetention(projectDir, name, options.keep);
  return { dir, reportPath, warnings };
}
