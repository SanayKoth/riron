import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { commitAll, createRepo, writeRepoFile } from '../helpers/git.js';
import { makeTempDir } from '../helpers/git.js';

/** One test file's tests: `[name, status]`; a status can also be `flaky` or `needs:<path>`. */
export type TestSpec = Record<string, [string, string][]>;

export interface CheckProjectOptions {
  scripts?: Record<string, string>;
  /** Files of the project (the committed base). */
  files?: Record<string, string>;
  tests?: TestSpec;
  /** Which test files a changed source file selects in `vitest related`. */
  related?: Record<string, string[]>;
  extraPackage?: Record<string, unknown>;
  /** A file the fake runner appends 120000 to, once per simulated sleep; the test's clock adds the file's sum to `performance.now()`. */
  clockFile?: string;
}

const FAKE_RUNNER = (log: string): string => `#!/usr/bin/env node
// A stand-in for vitest: reads tests.json and writes a vitest-style JSON report.
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
const spec = JSON.parse(fs.readFileSync('tests.json', 'utf8'));
let outFile; let pattern; let related = false; const positional = []; const excluded = [];
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg.startsWith('--outputFile.json=')) outFile = arg.slice('--outputFile.json='.length);
  else if (arg === '-t') pattern = new RegExp(args[++i]);
  else if (arg === '--exclude') excluded.push(args[++i]);
  else if (arg === 'related') related = true;
  else if (arg.startsWith('-') || arg === 'run') continue;
  else positional.push(arg);
}
let files;
if (related) files = [...new Set(positional.flatMap((file) => [...(spec.files[file] ? [file] : []), ...((spec.related || {})[file] || [])]))];
else if (positional.length > 0) files = positional;
else files = Object.keys(spec.files).filter((file) => !excluded.includes(file));
const testResults = [];
let failed = false;
for (const file of files) {
  const assertionResults = [];
  for (const [name, wantedStatus] of spec.files[file] || []) {
    let wanted = wantedStatus;
    if (pattern && !pattern.test(name)) continue;
    let status = wanted;
    // Statuses that simulate the machine sleeping: the run bumps a fake clock (see the pipeline tests) and, in most of them, fails.
    // sleep-pass / sleep-fail: slept, and passed / failed, in every run. sleep-fail-once: slept and failed in the first run in this copy, passed after.
    // sleep-fail-then-fail: slept and failed in the first run in this copy, failed without sleeping after. if:<file>:<status>: that status while the file exists, else passed.
    if (wanted.startsWith('if:')) {
      const [, flag, ...rest] = wanted.split(':');
      wanted = fs.existsSync(flag) ? rest.join(':') : 'passed';
      status = wanted;
    }
    if (wanted.startsWith('sleep-')) {
      const first = !fs.existsSync('.sleep-marker');
      fs.writeFileSync('.sleep-marker', 'x');
      const sleeps = wanted === 'sleep-pass' || wanted === 'sleep-fail' || ((wanted === 'sleep-fail-once' || wanted === 'sleep-fail-then-fail') && first);
      if (sleeps) fs.appendFileSync(spec.clockFile, '120000\\n');
      if (wanted === 'sleep-pass') status = 'passed';
      else if (wanted === 'sleep-fail-once') status = first ? 'failed' : 'passed';
      else status = 'failed';
    } else if (wanted === 'flaky') {
      if (fs.existsSync('.flaky-marker')) status = 'passed';
      else { fs.writeFileSync('.flaky-marker', 'x'); status = 'failed'; }
    } else if (wanted.startsWith('needs:')) status = fs.existsSync(wanted.slice(6)) ? 'passed' : 'failed';
    if (status === 'failed') failed = true;
    assertionResults.push({ ancestorTitles: [], fullName: name, status, title: name, failureMessages: status === 'failed' ? ['AssertionError: ' + name + ' failed\\n    at x'] : [] });
  }
  testResults.push({ assertionResults, status: assertionResults.some((a) => a.status === 'failed') ? 'failed' : 'passed', message: '', name: path.resolve(file) });
}
if (outFile) fs.writeFileSync(outFile, JSON.stringify({ testResults }));
console.log('fake vitest ran ' + files.length + ' file(s)');
process.exit(failed ? 1 : 0);
`;

const BUILD_JS = `const fs = require('fs'); fs.mkdirSync('dist', { recursive: true }); fs.writeFileSync('dist/out.txt', 'built'); console.log('built');\n`;
const TYPECHECK_JS = `const fs = require('fs');
const text = fs.existsSync('diagnostics.txt') ? fs.readFileSync('diagnostics.txt', 'utf8') : '';
process.stdout.write(text);
process.exit(text.trim() === '' ? 0 : 2);
`;

export interface CheckProject {
  repo: string;
  /** Every invocation of the fake runner, one JSON array of arguments per line, in this file. */
  runnerLog: string;
}

/** A committed throwaway repo with build, typecheck and test scripts, a fake node_modules and a fake test runner. */
export function makeCheckProject(options: CheckProjectOptions = {}): CheckProject {
  const repo = createRepo();
  const runnerLog = join(makeTempDir('riron-runner-log-'), 'log.txt');
  writeFileSync(runnerLog, '');
  writeRepoFile(repo, '.gitignore', 'node_modules/\ndist/\n.flaky-marker\n.sleep-marker\n');
  writeRepoFile(
    repo,
    'package.json',
    JSON.stringify({
      name: 'check-fixture',
      version: '1.0.0',
      scripts: options.scripts ?? { build: 'node build.js', typecheck: 'node typecheck.js', test: 'vitest run' },
      devDependencies: { vitest: '1.0.0' },
      ...options.extraPackage,
    }),
  );
  writeRepoFile(repo, 'build.js', BUILD_JS);
  writeRepoFile(repo, 'typecheck.js', TYPECHECK_JS);
  writeRepoFile(repo, 'src/a.js', 'module.exports = 1;\n');
  writeRepoFile(repo, 'src/b.js', 'module.exports = 2;\n');
  writeRepoFile(
    repo,
    'tests.json',
    JSON.stringify({
      files: options.tests ?? { 'a.test.js': [['a one', 'passed'], ['a two', 'passed']], 'b.test.js': [['b one', 'passed']], 'c.test.js': [['c one', 'passed']] },
      related: options.related ?? { 'src/a.js': ['a.test.js'], 'src/b.js': ['b.test.js'] },
      ...(options.clockFile === undefined ? {} : { clockFile: options.clockFile }),
    }),
  );
  for (const [path, content] of Object.entries(options.files ?? {})) writeRepoFile(repo, path, content);
  commitAll(repo, 'init');
  // ignored files: the installed dependencies that run copies clone
  mkdirSync(join(repo, 'node_modules', '.bin'), { recursive: true });
  writeFileSync(join(repo, 'node_modules', '.bin', 'vitest'), FAKE_RUNNER(runnerLog));
  chmodSync(join(repo, 'node_modules', '.bin', 'vitest'), 0o755);
  return { repo, runnerLog };
}
