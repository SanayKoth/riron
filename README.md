# Riron

Riron is a desktop app that inspects code written by AI coding agents (Claude Code first). When the agent finishes a turn, Riron snapshots your project, runs checks on copies of it, and reports confirmed regressions through its companion character, Rin. Riron only ever reads your project: it never edits your files, git index, branches, refs or worktrees.

This repository is a pnpm monorepo. It currently contains the inspection engine's snapshot module (`packages/engine`); there is no UI yet.

## Requirements

- Node.js 22 or newer
- pnpm (the version pinned in `package.json` `packageManager`; `corepack enable` picks it up)
- git on your `PATH`

## Install

```sh
pnpm install
```

## Test, typecheck, build

```sh
pnpm test        # Vitest, across all workspaces
pnpm typecheck
pnpm build
```

Tests create throwaway git repositories in your OS temp directory and use a local git identity, so they do not depend on your git config.

## Run the snapshot CLI

Captures a snapshot of a repository's working tree (tracked, staged, unstaged and untracked files, respecting `.gitignore`) and prints it as JSON. With `--export`, it also writes the snapshot as plain files into a folder that must not exist yet or must be empty.

```sh
pnpm --filter @riron/engine snapshot <repoPath> [--export <destDir>]
```

Relative paths are resolved from the directory you run the command in. The folder passed to `--export` must be outside the repository being snapshotted.
