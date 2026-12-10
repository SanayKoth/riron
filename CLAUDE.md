# Riron: notes for Claude Code

## Names
- Product: Riron. Companion character: Rin. Use "Riron" in product-facing text and code names, and "Rin" for the character.

## Repo
- pnpm workspace monorepo. Engine code lives in packages/engine (TypeScript, Node 24 LTS, ESM). Tests use Vitest.
- The product plan is in docs/riron-plan.md. Read only the sections relevant to your task. If the plan and a task prompt disagree, follow the task prompt and mention the conflict.

## Hard rules
- Riron must never modify the user's project: no edits to their files, git index, branches, refs or worktrees. It only reads, and writes inside Riron-owned folders (~/.riron, overridable with RIRON_HOME).
- Riron never writes anything inside the user's `.git` (the git common dir), metadata included: no new files or folders, no content changes, no timestamp changes. Git calls that could write objects use a Riron-owned object store.
- Git is driven through the git CLI with execFile and an argument array (never a shell string), never through a JS git library. Git calls run with LC_ALL=C and with split-index, fsmonitor and sparse-checkout disabled.
- Snapshots are exported immediately after capture. The export is the durable copy; a tree ID alone is never stored for later use.
- The Claude Code Stop hook must only notify and exit 0 immediately. Never block, never print to stdout. SubagentStop never triggers an inspection.
- The UserPromptSubmit hook may print only `hookSpecificOutput.additionalContext` JSON carrying findings the user explicitly accepted; it never blocks.
- The model never writes expected values or shell commands. Probes are JSON data run by the harness.
- Never claim more safety than is built. A git worktree or folder copy is not a sandbox.
- Every feature ships with Vitest tests. Tests that need git create throwaway repos in temp directories.
- No new dependencies without stating why. Never commit or push without the developer's approval.
- Agents never run package-manager commands (npm, pnpm, yarn, bun installs) in the repository; only in throwaway temp folders, with absolute paths. (The repo's own pnpm install stays the developer's job.)
