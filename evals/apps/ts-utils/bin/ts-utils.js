#!/usr/bin/env node
// Runs the TypeScript source directly (Node strips the types), so the CLI needs no build step.
import { main } from '../src/cli.ts';

const { output, code } = main(process.argv.slice(2));
console.log(output);
process.exitCode = code;
