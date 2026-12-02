import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MCP_ALLOW_RULE, buildMcpAddCommand } from '../mcp/config.js';

// Next to this CLI: riron-mcp.ts when run from src, riron-mcp.js when run from a build.
const serverPath = fileURLToPath(new URL(`../mcp/riron-mcp${extname(fileURLToPath(import.meta.url))}`, import.meta.url));
const home = process.env.RIRON_HOME;

console.error(
  'Run this command yourself to add the Riron MCP server to your Claude Code (local scope: it is stored in your user config, not in the project). ' +
    'Nothing was run and nothing was written: Riron never runs claude, never edits ~/.claude.json and never writes .mcp.json. ' +
    `The command pins this Node binary (${process.execPath}), so regenerate it after changing Node versions.`,
);
console.log(buildMcpAddCommand({ execPath: process.execPath, serverPath, home: home !== undefined && home !== '' ? home : undefined }));
console.error(
  `Optional: to let Claude Code call the Riron tools without asking each time, add this allow rule to your permissions: ${MCP_ALLOW_RULE}`,
);
