# Riron PM status

Last updated: 2026-11-18. Read this first when picking up the project.

Status meanings: **Planned** · **Next** · **In progress** · **Implemented** (code written) · **Tested** (automated tests pass, run in-session) · **Verified** (checked by hand) · **Committed**.

## How we work

Per task: explain what and why, write `docs/tasks/task-NN.md`, delegate implementation to a Sonnet subagent, review and verify myself, classify (accepted / accepted with limitations / needs revision / blocked), report, update this file. Commit only after Sanay approves.

Standing instructions from Sanay:

1. **Verify continuously, not just at commit time.** After every subagent result, and whenever a session resumes, scan the codebase and run my own checks before reporting. At minimum:
   - `git status` and `git diff`
   - `pnpm typecheck` and `pnpm test`
   - read every changed file
   - grep for the CLAUDE.md hard rules: no shell-string exec or `spawn` with `shell: true`; all git calls through `src/git/run.ts`; no writes outside RIRON_HOME or temp dirs; no new dependencies without a stated reason
   - run the task's manual checks myself where possible

   Report what was checked, how, and the result. Never mark anything Verified on the subagent's word.
2. **Give practical steps whenever Sanay needs to do something:** exact commands, which folder or terminal to run them in, what he should see, and what to do if he sees something else.

Other rules: never claim something was tested unless it ran in this session. Ask before architecture, security, dependency or product decisions. Check current official docs before relying on Claude Code hooks, Tauri or Playwright behaviour. Ask before adding hooks to any project other than `~/riron-playground`.

## Milestone 1 tracker (headless core verification prototype, Node/TypeScript web apps)

| # | Task | Status | Notes |
|---|------|--------|-------|
| 1 | Repo scaffold and snapshot module | Verified; committed (initial commit), push pending | 24 tests pass. Manual check done 2026-11-18 (see below) |
| 2 | Hook receiver and settle detector | Next (spec written, not delegated) | docs/tasks/task-02.md. Waiting on Node 24 test run |
| 3 | Run harness | Planned | Start a Node app from a recipe, readiness, stripped env, limits, kill the process tree |
| 4 | Probe format v0 (HTTP) and differential runner | Planned | Noise cancelling via two reference runs |
| 5 | Evaluation corpus v0 | Planned | Two planted-bug Node apps, clean changes, scoring script |
| 6 | Delegation spike | Planned | Resume a Claude Code session from outside; which login it uses |
| 7 | Fast checks and reference cache | Planned | |
| 8 | Model gateway, intent and probe writing | Planned | |
| 9 | Browser probes (Playwright) | Planned | Version-pinned browser by default |
| 10 | Gate and reference policy | Planned | |
| 11 | Headless report and tester round | Planned | 3 to 5 testers |

## Task 1 manual check (2026-11-18)

Playground: `~/riron-playground`, a throwaway repo with one commit, then a staged change (a.txt), an unstaged change (b.txt), staged-plus-unstaged (c.txt), an untracked file, and ignored `node_modules/` and `.env`.

Recorded before and after each run: `git status --porcelain --ignored`, `git worktree list`, `git for-each-ref`, `git stash list`, `.git/HEAD`, sha256 of `.git/index`, sha256 of every working file.

| Check | Result |
|-------|--------|
| Export has staged, unstaged and untracked changes | Pass; every file byte-identical to the working tree |
| No node_modules, .env, .git or .riron-incomplete in export | Pass |
| Two runs give the same treeId | Pass (`e59188ae…`), exports identical |
| Git state unchanged, including `.git/index` bytes | Pass, across all three runs |
| Appending to a file changes the treeId | Pass (`66926828…`) |
| No leftover `riron-index-*` temp dirs | Pass |

Known limitations carried forward: every file rehashed on capture (about 0.6 s per 2,000 files); un-checked-out submodule gives no warning; LFS untested; cleanup scans one folder level.

## Decisions log

- Snapshots: temp index + `git add -A` + `write-tree`, exported with `read-tree` + `checkout-index --prefix` into a plain Riron-owned folder. No worktree registration. Exports are the durable copy (git gc may prune unreferenced objects).
- Stop is the only trigger; SubagentStop is logged only. Hook always exits 0 fast.
- Playwright uses its version-pinned browser.
- Node 24 LTS for development.
- esbuild install script denied in pnpm-workspace.yaml.
- docs/riron-plan.md is transcribed from the plan PDF (2026-11-18). Later decisions recorded here override it.
- Hook body limit 1 MB, not 256 KB (my call, 2026-11-18): `last_assistant_message` and expanded pasted prompts can exceed 256 KB, and a rejected prompt-submit would lose its cancel. One constant, easy to change.

## Pre-commit checks for Task 1 (2026-11-18)

- `git add -A --dry-run`: 30 files, all source, config and docs. node_modules is ignored; no dist, coverage, .DS_Store or ~/.riron paths.
- Secret grep over those files: only test fixtures (`SECRET=1` in a throwaway repo). The lockfile has no registry URLs or auth tokens.
- Hard-rule grep: one `execFile` (in `src/git/run.ts`), no git calls elsewhere, writes only to temp dirs, the export dest (refused inside the repo) and the cleanup root. Dev dependencies only.
- `.node-version` (24) added, approved.
- Remote `origin` is github.com/SanayKoth/riron, reachable and empty.

## Open items for Sanay

- Push the initial commit (steps given 2026-11-18).
- Node 24: done 2026-11-18. fnm 1.39.0, Node v24.22.3 default, corepack enabled, pnpm 12.21.0, `pnpm install` up to date. I ran typecheck (clean) and tests (24/24) on Node 24 myself. The run took 92 s against 53 s on 25 (mostly transform time); re-time on the next run. Node 24 type stripping verified: a `.ts` file runs with no warning, about 55 ms startup. Note: my tool shell doesn't load .zshrc, so I run commands via `zsh -i -c`.

- Weekly hours (to turn the 20 to 25 week plan into dates).
- Monthly model spending cap during development.
