# Riron PM status

Last updated: 2026-11-19. Read this first when picking up the project.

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
| 1 | Repo scaffold and snapshot module | Done: verified, committed 7b1f512, pushed to origin/main | 24 tests pass. Manual check done 2026-11-18 (see below) |
| 2 | Hook receiver and settle detector | Done: verified, committed (approved 2026-11-19); accepted with limitations | docs/tasks/task-02.md. See "Task 2 review" below |
| 3 | Run harness | Next | Start a Node app from a recipe, readiness, stripped env, limits, kill the process tree |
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

## Task 2 review (2026-11-18)

Subagent (Sonnet) reported 80/80 tests. My own checks:

- Diff: only `run.ts` (Part 0), `index.ts` exports and two package scripts changed. Everything else is new files in `src/{home,server,hook,settle,watch,cli}` and tests. Lockfile unchanged, no dependencies added.
- Read every changed and new file. The tests assert real behaviour: child-process forwarder runs with exact bytes and exit codes, status codes, fake-clock settle timing, and a real-repo integration test with an unchanged repo fingerprint.
- Hard-rule greps clean: one `execFile` (`run.ts`), no git calls elsewhere, writes only into the Riron home. Tests never touched the real ~/.riron.
- **Finding, environmental:** `tsc` (native TypeScript 7 binary) is sometimes SIGKILLed by macOS with "Code Signature Invalid", even though `codesign --verify --strict` passes (Microsoft Developer ID). Crash reports are in ~/Library/Logs/DiagnosticReports/tsc-*.ips. Reruns pass. If it keeps happening, consider TypeScript 5.x (plain JS); that's a dependency change, so ask Sanay first.
- **Finding, needs revision:** the suite is flaky on this 8 GB Air under default Vitest parallelism. One run had a worker fail to start (3/10 files ran); another had a forwarder timing test at 1775 ms against a 1500 ms limit. Revision requested: run timing tests alone and cap workers at 4, without loosening the assertions.
- `hooks-config` uses fnm's permanent node path (`~/.local/share/fnm/node-versions/v24.22.3/...`), not a per-shell link. It pins the Node version, so the snippet must be regenerated after a Node upgrade (a stderr note is being added).

Manual checks (real `claude -p`, Claude Code 2.1.327 bundled with the VS Code extension; `claude` is not on PATH), engine run with `--quiet-ms 5000`:

| # | Check | Result |
|---|---|---|
| 1 | `claude -p "add a line saying hi to a.txt"` | Pass: prompt-submit, then stop, settling, settled, export. Export has the `hi` line; all files identical to the working tree; no .env or node_modules; refs and worktrees unchanged |
| 2 | Prompt using a subagent | Pass: subagent-stop logged and ignored, one settle only after the main Stop, export has both edits |
| 3 | Engine stopped (SIGINT) | Pass: engine.json removed; Claude exit 0 in 4.4 s; both events logged to hook-errors.log |
| 4 | curl | Pass: no token gets 401, wrong token 401, Origin with valid token 403, valid 204, GET 405. Bound to 127.0.0.1 only (lsof); unreachable via the LAN IP |

Revision (test reliability), reviewed 2026-11-18:
- `pnpm test` is now two runs in sequence: `test:main` (8 files) then `test:timing` (forwarder and integration, `--no-file-parallelism`). `maxWorkers: 4`. A warm-up spawn sits in the forwarder tests. The hooks-config CLI test runs in-process. No assertion was loosened (forwarder still under 1500 ms).
- I ran the full suite 3 times in a row: 80/80 each time (66 main + 14 timing).
- Typecheck: 1 of 4 runs was SIGKILLed (crash report `tsc-2026-11-18-221859.ips`, "Code Signature Invalid"); the other 3 were clean with no type errors.
- Classification: **accepted with limitations.** The limitation is the environmental native-binary kills below, not Task 2 code.

## Follow-ups

- **Native binaries killed by macOS:** 7 crash reports on 2026-11-18 (`tsc` and `esbuild`), all "SIGKILL (Code Signature Invalid)", though the signatures verify. Affects `pnpm typecheck` and anything run through tsx (the `watch`, `snapshot` and `hooks-config` CLIs). Next step before Task 3: try a fresh reinstall (`pnpm install --force`) and see whether the kills stop. If not, options are TypeScript 5.x (plain JS) and running CLIs via Node type stripping instead of tsx; both are dependency or architecture changes, so ask Sanay.
  - 2026-11-19: ran `pnpm install --force` (no package changes, 43 reused). After that: typecheck 6/6 clean, no new tsc/esbuild crash reports; full suite 80/80 once; `test:main` 66/66 three more times. One `pnpm test` run before those stopped after 4 of 8 files with no error output kept, and I couldn't reproduce it. Likely memory pressure (8 GB, 2.8M pageouts, about 9 s worker startup, 90% of test time is TS transform). Watching it; if it recurs, capture the log and consider Vitest `isolate: false`.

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

- Node 24: done 2026-11-18. fnm 1.39.0, Node v24.22.3 default, corepack enabled, pnpm 12.21.0, `pnpm install` up to date. I ran typecheck (clean) and tests (24/24) on Node 24 myself. The run took 92 s against 53 s on 25 (mostly transform time); re-time on the next run. Node 24 type stripping verified: a `.ts` file runs with no warning, about 55 ms startup. Note: my tool shell doesn't load .zshrc, so I run commands via `zsh -i -c`.

- Weekly hours (to turn the 20 to 25 week plan into dates).
- Monthly model spending cap during development.
