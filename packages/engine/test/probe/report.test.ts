import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { exitCodeFor, inspectionName, writeInspection } from '../../src/probe/report.js';
import type { Report } from '../../src/probe/report.js';
import { makeTempDir } from '../helpers/git.js';

const baseReport = (overrides: Partial<Report> = {}): Report => ({
  status: 'compared',
  reference: { rev: 'HEAD', treeId: 'a', exportDir: '/a' },
  next: { treeId: 'b', exportDir: '/b' },
  findings: [],
  results: [],
  bindings: [],
  coverage: { probes: 0, byVerdict: {}, referenceNotFound: 0 },
  timing: { runs: [], totalMs: 1 },
  noiseSummary: { probesWithNoise: 0, noise: [] },
  discovery: { routes: 0, pages: 0, bins: 0 },
  runs: [],
  warnings: [],
  ...overrides,
});

describe('inspection names', () => {
  it('match the pattern and contain no colon', () => {
    const name = inspectionName();
    expect(name).toMatch(/^\d{8}T\d{6}Z-[0-9a-f]{8}$/);
    expect(name).not.toContain(':');
    expect(inspectionName(new Date('2026-11-29T17:30:00.123Z'), '1a2b3c4d')).toBe('20261129T173000Z-1a2b3c4d');
  });
});

describe('retention', () => {
  it('keeps the newest 20 inspection folders, and touches nothing else', async () => {
    const home = makeTempDir('riron-home-');
    const projectDir = join(home, 'inspections', 'proj-12345678');
    const otherDir = join(home, 'inspections', 'other-87654321');
    const fakes: string[] = [];
    for (let i = 0; i < 22; i++) {
      const name = inspectionName(new Date(Date.UTC(2020, 0, 1 + i, 12)), i.toString(16).padStart(8, '0'));
      fakes.push(name);
      mkdirSync(join(projectDir, name), { recursive: true });
      writeFileSync(join(projectDir, name, 'report.json'), '{}');
    }
    mkdirSync(join(projectDir, 'keep-me-notes'));
    writeFileSync(join(projectDir, 'readme.txt'), 'x');
    mkdirSync(join(otherDir, fakes[0] as string), { recursive: true });

    const written = await writeInspection({
      home,
      projectName: 'proj-12345678',
      report: baseReport(),
      probes: [],
      observations: [{ name: 'reference-a', observations: [] }],
    });
    expect(written.warnings).toEqual([]);
    expect(existsSync(join(written.dir, 'report.json'))).toBe(true);
    expect(existsSync(join(written.dir, 'probes.json'))).toBe(true);
    expect(existsSync(join(written.dir, 'observations', 'reference-a.json'))).toBe(true);
    expect(JSON.parse(readFileSync(written.reportPath, 'utf8')).status).toBe('compared');

    const inspections = readdirSync(projectDir).filter((n) => /^\d{8}T\d{6}Z-[0-9a-f]{8}$/.test(n)).sort();
    expect(inspections).toHaveLength(20);
    expect(inspections).toContain(basename(written.dir));
    expect(inspections.slice(0, 19)).toEqual(fakes.slice(3)); // the 3 oldest fakes are gone
    expect(readdirSync(projectDir)).toContain('keep-me-notes');
    expect(readdirSync(projectDir)).toContain('readme.txt');
    expect(readdirSync(otherDir)).toEqual([fakes[0]]);
  });
});

describe('findings and the exit code', () => {
  it('a report with only changed results has no findings and exits 0', () => {
    const report = baseReport({
      results: [{ probeId: 'p', probe: { id: 'p', kind: 'cli', source: 'file', command: { bin: 'x', args: [] } }, verdict: 'changed', details: { differences: [] } }],
    });
    expect(report.findings).toEqual([]);
    expect(exitCodeFor(report)).toBe(0);
  });

  it('a finding exits 1, could-not-verify exits 2', () => {
    const finding = { kind: 'new-failure', evidenceLevel: 'differential probe', label: 'suspected', summary: 's', evidence: {} } as const;
    expect(exitCodeFor({ status: 'compared', findings: [finding] })).toBe(1);
    expect(exitCodeFor({ status: 'new-version-fails-to-start', findings: [{ ...finding, kind: 'new-version-fails-to-start' }] })).toBe(1);
    expect(exitCodeFor({ status: 'could-not-verify', findings: [] })).toBe(2);
  });
});
