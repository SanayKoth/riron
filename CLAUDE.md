# Riron: notes for Claude Code
- Product name: Riron. Companion character: Rin. Use "Riron" in product-facing text and code names.
- Monorepo: pnpm workspaces. Engine code lives in packages/engine (TypeScript, Node 22+, ESM).
- The engine must never modify the user's project: no edits to their files, git index, branches, refs or worktrees. It only reads, and it writes inside Riron-owned folders.
- Git is driven through the git CLI with execFile (never a shell string), never through a JS git library.
- Every feature ships with Vitest tests. Tests that need git create throwaway repos in temp directories.
- Do not add dependencies without saying why in your report.
- Do not commit or push; the developer reviews, commits and pushes.
