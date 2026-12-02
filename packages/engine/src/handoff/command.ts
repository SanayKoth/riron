import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createHash } from 'node:crypto';
import { HANDOFF_DIR } from '../home/index.js';
import { INSPECTIONS_DIR, INSPECTION_NAME } from '../probe/report.js';
import type { Report } from '../probe/report.js';
import { projectFolderName } from '../watch/index.js';
import { findRepoRoot } from './project.js';
import {
  createRecord,
  deliveriesOf,
  findActiveForFinding,
  findRecordById,
  listRecords,
  newHandoffId,
  readDeliveries,
  withdrawRecord,
} from './store.js';
import type { HandoffRecord, HandoffVia } from './store.js';
import { buildHandoffText, summaryOf } from './text.js';

export const HANDOFF_USAGE = [
  'Usage (from packages/engine):',
  '  pnpm run handoff accept <projectRoot> [--inspection <name>|latest] --finding <n> --via mcp|prompt [--yes]',
  '  pnpm run handoff list <projectRoot>',
  '  pnpm run handoff show <id>',
  '  pnpm run handoff withdraw <id>',
].join('\n');

export interface HandoffIo {
  home: string;
  /** Where relative paths start (the folder the user typed the command in). */
  cwd: string;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Whether stdin and stdout are a terminal. Without one, `accept` needs --yes. */
  isTTY: boolean;
  ask: (question: string) => Promise<string>;
  now?: () => Date;
}

class CommandError extends Error {}

function fail(message: string): never {
  throw new CommandError(message);
}

function repoRootOf(io: HandoffIo, arg: string): string {
  const given = resolve(io.cwd, arg);
  const root = findRepoRoot(given);
  if (root === null) fail(`${given} is not inside a git repository.`);
  let real: string;
  try {
    real = realpathSync(given);
  } catch {
    return fail(`${given} does not exist.`);
  }
  if (real !== root) fail(`${given} is inside the repository ${root}; pass the repository root.`);
  return root;
}

function loadReport(io: HandoffIo, root: string, inspection: string): { name: string; report: Report } {
  const dir = join(io.home, INSPECTIONS_DIR, projectFolderName(root));
  let name = inspection;
  if (inspection === 'latest') {
    let names: string[] = [];
    try {
      names = readdirSync(dir).filter((n) => INSPECTION_NAME.test(n)).sort();
    } catch {
      /* none */
    }
    const newest = names.at(-1);
    if (newest === undefined) return fail(`no inspections for ${root}; run "pnpm run diff" first.`);
    name = newest;
  } else if (!INSPECTION_NAME.test(inspection)) {
    fail(`"${inspection}" is not an inspection name (like 20261201T231959Z-73631cca) or "latest".`);
  }
  try {
    const report = JSON.parse(readFileSync(join(dir, name, 'report.json'), 'utf8')) as Report;
    if (!Array.isArray(report.findings)) fail('report.json has no findings list');
    return { name, report };
  } catch (error) {
    if (error instanceof CommandError) throw error;
    return fail(`cannot read the report of inspection ${name}: ${(error as Error).message}`);
  }
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

async function accept(io: HandoffIo, argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { inspection: { type: 'string' }, finding: { type: 'string' }, via: { type: 'string' }, yes: { type: 'boolean' } },
  });
  const [projectArg, ...extra] = positionals;
  if (projectArg === undefined || extra.length > 0) fail('accept needs exactly one <projectRoot>.');
  if (values.via !== 'mcp' && values.via !== 'prompt') fail('--via mcp|prompt is required (there is no default).');
  const via: HandoffVia = values.via;
  const number = Number(values.finding);
  if (values.finding === undefined || !Number.isInteger(number) || number < 1) fail('--finding <n> is required; finding numbers start at 1.');

  const root = repoRootOf(io, projectArg);
  const projectDir = join(io.home, HANDOFF_DIR, projectFolderName(root));
  const { name, report } = loadReport(io, root, values.inspection ?? 'latest');
  const finding = report.findings[number - 1];
  if (finding === undefined) {
    fail(`inspection ${name} has ${report.findings.length} suspected finding(s); --finding must be from 1 to ${report.findings.length}.`);
  }
  const existing = findActiveForFinding(listRecords(projectDir), name, number);
  if (existing !== undefined) {
    fail(`finding ${number} of ${name} is already accepted as ${existing.id} (${existing.via}). Withdraw it first: handoff withdraw ${existing.id}`);
  }
  if (!io.isTTY && values.yes !== true) fail('no terminal to ask on; pass --yes to confirm sending.');

  let id = newHandoffId();
  let text = buildHandoffText(id, finding, report);
  io.out(text);
  io.out('');
  if (values.yes === true) {
    io.out(`--yes given: sending via ${via}.`);
  } else {
    const answer = (await io.ask(`Send this to your Claude Code via ${via}? [y/N] `)).trim().toLowerCase();
    if (answer !== 'y' && answer !== 'yes') {
      io.out('Not accepted. Nothing was written.');
      return 0;
    }
  }

  const record = (): HandoffRecord => ({
    id,
    projectRoot: root,
    inspection: name,
    finding: number,
    via,
    state: 'accepted',
    createdAt: (io.now?.() ?? new Date()).toISOString(),
    summary: summaryOf(finding),
    text,
    textSha256: sha256(text),
  });
  for (let attempt = 0; ; attempt++) {
    try {
      createRecord(projectDir, record());
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt >= 5) throw error;
      id = newHandoffId(); // the id is part of the text, so rebuild it
      text = buildHandoffText(id, finding, report);
    }
  }
  io.out(`accepted ${id} (via ${via}).`);
  io.out(
    via === 'mcp'
      ? 'Claude Code can fetch it with the riron MCP tools (see "pnpm run mcp-config" to add the server).'
      : 'It will ride along with the next prompt you submit in this project, if the engine is running (pnpm run watch).',
  );
  return 0;
}

function list(io: HandoffIo, argv: string[]): number {
  const { positionals } = parseArgs({ args: argv, allowPositionals: true, options: {} });
  const [projectArg, ...extra] = positionals;
  if (projectArg === undefined || extra.length > 0) fail('list needs exactly one <projectRoot>.');
  const root = repoRootOf(io, projectArg);
  const projectDir = join(io.home, HANDOFF_DIR, projectFolderName(root));
  const skipped: string[] = [];
  const records = listRecords(projectDir, (m) => skipped.push(m));
  const deliveries = readDeliveries(projectDir, (m) => skipped.push(m));
  if (records.length === 0) io.out('no accepted findings for this project.');
  for (const record of records) {
    const mine = deliveriesOf(deliveries, record.id);
    const delivered = mine.length === 0 ? 'not delivered' : mine.map((d) => `${d.at} via ${d.via}${d.sessionId === undefined ? '' : ` (session ${d.sessionId})`}`).join('; ');
    io.out(`${record.id}  ${record.via}  ${record.state}  created ${record.createdAt}  deliveries: ${delivered}`);
    io.out(`    ${record.summary}`);
  }
  for (const message of skipped) io.err(`warning: ${message}`);
  return 0;
}

function show(io: HandoffIo, argv: string[]): number {
  const { positionals } = parseArgs({ args: argv, allowPositionals: true, options: {} });
  const [id, ...extra] = positionals;
  if (id === undefined || extra.length > 0) fail('show needs exactly one <id>.');
  const found = findRecordById(join(io.home, HANDOFF_DIR), id);
  if (found === null) fail(`no hand-off ${id}.`);
  const { text, ...meta } = found.record;
  io.out(JSON.stringify(meta, null, 2));
  io.out('');
  io.out(text);
  return 0;
}

function withdraw(io: HandoffIo, argv: string[]): number {
  const { positionals } = parseArgs({ args: argv, allowPositionals: true, options: {} });
  const [id, ...extra] = positionals;
  if (id === undefined || extra.length > 0) fail('withdraw needs exactly one <id>.');
  const found = findRecordById(join(io.home, HANDOFF_DIR), id);
  if (found === null) fail(`no hand-off ${id}.`);
  if (found.record.state === 'withdrawn') {
    io.out(`${id} is already withdrawn.`);
    return 0;
  }
  withdrawRecord(found.projectDir, found.record, io.now?.());
  io.out(`withdrawn ${id}. It will not be delivered again.`);
  return 0;
}

/** Runs one `handoff` command. Returns the exit code (0 ok, 2 refused or bad usage). */
export async function runHandoffCommand(argv: string[], io: HandoffIo): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case 'accept':
        return await accept(io, rest);
      case 'list':
        return list(io, rest);
      case 'show':
        return show(io, rest);
      case 'withdraw':
        return withdraw(io, rest);
      default:
        io.err(HANDOFF_USAGE);
        return command === undefined || command === '--help' || command === '-h' ? 0 : 2;
    }
  } catch (error) {
    if (error instanceof CommandError || (error as NodeJS.ErrnoException).code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' || (error as NodeJS.ErrnoException).code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') {
      io.err(`${(error as Error).message}\n${HANDOFF_USAGE}`);
      return 2;
    }
    throw error;
  }
}

/** Used by the engine log and tests. */
export function projectDirOf(home: string, projectRoot: string): string {
  return join(home, HANDOFF_DIR, projectFolderName(projectRoot));
}
