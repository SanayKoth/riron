import { createInterface } from 'node:readline/promises';
import { ensureHome, resolveHomeDir } from '../home/index.js';
import { runHandoffCommand } from '../handoff/command.js';

// pnpm runs scripts from the package folder; INIT_CWD is where the user actually typed it.
const cwd = process.env.INIT_CWD ?? process.cwd();

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

runHandoffCommand(process.argv.slice(2), {
  home: ensureHome(resolveHomeDir()),
  cwd,
  out: (line) => console.log(line),
  err: (line) => console.error(line),
  isTTY: process.stdin.isTTY === true && process.stdout.isTTY === true,
  ask,
}).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(`riron handoff: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  },
);
