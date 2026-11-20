import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildHooksConfig } from '../hook/config.js';

// Next to this CLI: riron-hook.ts when run from src, riron-hook.js when run from a build.
const hookPath = fileURLToPath(
  new URL(`../hook/riron-hook${extname(fileURLToPath(import.meta.url))}`, import.meta.url),
);
const home = process.env.RIRON_HOME;

const config = buildHooksConfig({
  execPath: process.execPath,
  hookPath,
  home: home !== undefined && home !== '' ? home : undefined,
});

console.error(
  'Paste this into <your project>/.claude/settings.local.json (merge with any existing "hooks"). Nothing was written. ' +
    `The snippet pins this Node binary (${process.execPath}), so regenerate it after changing Node versions.`,
);
console.log(JSON.stringify(config, null, 2));
