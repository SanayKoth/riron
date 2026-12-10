# Riron PM status

Last updated: 2026-12-10. Read this first when picking up the project. Keep this date current on every edit.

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

Usage window (from Sanay, 2026-12-05): write full test and eval output to files and read only the summaries and the cases that changed; every subagent brief includes this rule. A long subagent run can hit the 5-hour usage limit; its work is saved and the same subagent is resumed after the reset.

Other rules: never claim something was tested unless it ran in this session. Ask before architecture, security, dependency or product decisions. Check current official docs before relying on Claude Code hooks, Tauri or Playwright behaviour. Ask before adding hooks to any project other than `~/riron-playground`.

## Milestone 1 tracker (headless core verification prototype, Node/TypeScript web apps)

| # | Task | Status | Notes |
|---|------|--------|-------|
| 1 | Repo scaffold and snapshot module | Done: verified, committed 7b1f512, pushed to origin/main | 24 tests pass. Manual check done 2026-11-18 (see below) |
| 2 | Hook receiver and settle detector | Done: verified, committed 147b96c, pushed; accepted with limitations | docs/tasks/task-02.md. See "Task 2 review" below |
| 3 | Run harness | Done: verified, committed 0f8d729, pushed; accepted with limitations. Task 3b follow-ups accepted 2026-11-27, committed (approved 2026-11-28) | Start a Node app from a recipe, readiness, stripped env, limits, kill the process tree |
| 4 | Probe format v0, generated probes and differential runner | Accepted with limitations; Verified; committed `3d057d8` (approved 2026-11-30) | HTTP probe JSON format; deterministic probes generated from discovered routes, pages and CLI commands (no AI); runs on both versions with noise cancelled via two reference runs |
| 4b | Task 4 follow-ups: token rule, first error line in evidence, discovery skips test files (`docs/tasks/task-04b.md`) | Accepted; Verified; committed (approved 2026-11-30) | Ctrl-C manual check passed with no code change; `--concurrency` above 1 stays untested |
| 5 | Evaluation corpus v0 (`docs/tasks/task-05.md`) | Accepted; Verified; committed `9283e64`, pushed (approved 2026-11-30) | Two planted-bug apps (Express 4, Fastify 5), 10 bugs + 10 clean changes + a baseline each, runner and scorer |
| 5b | Discovery resolves mounted routers; eval dirty-check scope (`docs/tasks/task-05b.md`) | Accepted; Verified; committed `1177833`, pushed (approved 2026-12-01) | Backlog item promoted; success = both refactor cases show the base app's probes, all `same`, the rest of the corpus unchanged |
| 6 | Delegation spike (re-scoped 2026-11-27; `docs/tasks/task-06.md`) | Accepted with limitations; Verified; committed `bca8219`, pushed (approved 2026-12-01) | Two compliant hand-offs: (a) a local MCP tool Riron provides that the user's Claude Code calls to fetch accepted findings; (b) an accepted finding added as context on the user's next prompt via the UserPromptSubmit hook. Never `claude --resume` or `claude -p` from Riron. Verify both against current Claude Code docs first |
| 6b | Snapshot objects in a Riron-owned folder; secret files never snapshotted; `promptId` (`docs/tasks/task-06b.md`) | Accepted; Verified 2026-12-02; committed `e3da626` together with 6b/6c, pushed (approved 2026-12-02) | Repository `objects/` byte-identical after capture and export; `.env` and `.env.*` (except `.env.example`, `.env.sample` and `.env.template`) never in a snapshot or run copy |
| 6c | Persistent per-project object store, no alternates; `.git` byte-identical including timestamps; test hygiene (`docs/tasks/task-06c.md`) | Accepted; Verified 2026-12-02; committed `e3da626` together with 6b/6c, pushed (approved 2026-12-02) | Capture never consults the repository's objects; whole git common dir identical in content and mtimes; store capped and safe under concurrent captures |
| 6d | Retention for snapshot and reference exports, and eval results (`docs/tasks/task-06d.md`; before Task 7) | Accepted; Verified 2026-12-03 (Revisions 1 and 2); committed `d541440`, pushed (approved 2026-12-03) | Today nothing removes complete exports in `<home>/snapshots/<project>/<treeId>/` (only incomplete ones), and `<home>/evals/` has no retention either. Keep the newest N per project, never one in use, under the same disk floor |
| 7 | Fast checks and reference cache (`docs/tasks/task-07.md`) | Accepted; Verified 2026-12-06 (Revisions 1 to 3); committed `8aa1778`, pushed (approved 2026-12-06) | Project scripts (build, typecheck, lint, test) on reference and new version in run copies; per-diagnostic and per-test comparison; reference results cached by tree id; `check-regression` findings skip probes; awake-time limits and sleep re-runs; corpus v1 with blind suites |
| 7c | Restart after a crash; no knock-on findings (`docs/tasks/task-07c.md`) | Accepted; Verified 2026-12-09; committed `5f7b5af`, pushed (approved 2026-12-09) | A crash is one finding; the new version and a fresh reference restart at the same probe (at most 2 restart points); probes that can't run are `not-run`, never findings. Probe-only precision 17/23 → 15/15 (0 invalid) |
| 7d | Fast checks on dependency-change turns, using the agent's own install (`docs/tasks/task-07d.md`) | Accepted; Verified 2026-12-10; committed `98879a1`, pushed (approved 2026-12-10) | Fast checks only (probes stay could-not-verify); reference results only from the cache; read-only npm and pnpm install verification (fail-closed pnpm subset reader); 3 new corpus cases (60 total) |
| 7e | Runner command for composite test scripts (`docs/tasks/task-07e.md`) | Spec approved 2026-12-10 (one command; the extra arguments carried into both full and related runs; Riron's self-check uses `vitest run --no-file-parallelism`; no composite corpus case) | Optional `checks.testRunner` recipe field, so composite-script projects get related selection and per-test verdicts; success measure: the self-check on `~/projects/riron` re-measured (was 334 s) |
| 8 | Model gateway, intent and probe writing | Planned | Evaluation harness compares DeepSeek, gpt-oss-120b and a Qwen model on precision, recall and cost per inspection. Target about one combined model call per inspection. Dev free tiers only if they don't train on inputs; never send real user code to one that does |
| 9 | Browser probes (Playwright) | Planned | Version-pinned browser by default |
| 10 | Gate and reference policy | Planned | |
| 11 | Headless report and tester round | Planned | 3 to 5 testers; measure fast-check latency on a real small project (corpus latency, 1.1 s median, is from tiny apps and isn't representative) |

## Eval baseline

**Rule:** every later task that touches the engine reruns the corpus (`pnpm run eval` in `packages/engine`) and compares against this baseline per case: outcome, findings, and each probe's verdict. Any difference is explained in that task's review before it is accepted. When an accepted change moves the numbers on purpose, a clean run on its commit becomes the new baseline and the old one moves to the history table.

**Current baseline (single, set 2026-12-10 after Task 7d): corpus v1 with 60 cases, engine `98879a1`.** Task 7d added 3 dependency-change cases (`todo-api/clean-add-dependency`, `todo-api/bug-add-dependency-breaks-route`, `notes-app/clean-dependency-not-installed`); the 57 earlier cases are unchanged per case. Figures not mentioned below are as set after Task 7 (`8aa1778`) and were re-checked per case.

| Field | Value |
|---|---|
| Engine commit | `98879a1` (clean tree); previously `5f7b5af`, `8aa1778` |
| Corpus | v1 (3 apps, 60 cases: 28 bugs, 32 clean including 3 baselines; 3 of them are dependency-change cases). `todo-api` and `notes-app` carry `node:test` suites **written blind to the planted bugs** (67 and 70 tests; a separate subagent saw only copies of the apps, checked from its tool log), but by us. For comparison, the earlier bug-aware suites also caught 20/20 v0 bugs. `ts-utils` is TypeScript 5.9 with Vitest |
| Machine | Sanay's MacBook Air, Node v24.22.3, every run under `caffeinate -i` |
| Results | v1: `20261210T233938Z-a006602f` (clean `98879a1`), plus `20261210T041928Z-3f84b31f` and `20261210T042748Z-f9ed1fcd` (same code before the commit). v0 `--no-checks`: `20261210T233122Z-51af70a6` (clean), identical to `20261210T041113Z-9e150a62`. Earlier baselines: `5f7b5af` (v1 `20261210T024123Z-81f3d0a3`, v0 `20261210T023248Z-89267e08`), `8aa1778` (v1 `20261207T015439Z-945a9b4d`, v0 `20261207T014636Z-f6f9e041`). All pinned |
| **Recall with checks** (headline) | **24/28 = 85.7 %** (beta target 40 %); 23/27 before the dependency cases |
| Suspected precision with checks | 24/24 = 100 % (beta target 50 %) |
| **Recall, probe-only** (what a project with no tests gets; v0 `--no-checks`) | **13/28 = 46.4 %. The figure Task 8 must raise.** The new dependency bug is catchable only by the fast checks (probes can't run on dependency-change turns) |
| **Precision, probe-only** | **15/15 = 100 %, 0 invalid** (Task 7c). It was 17/23 at `8aa1778`: 6 invalid crash knock-ons in `ts-utils/bug-renamed-status-property`, now one finding after a restart. `todo-api/bug-post-unhandled-rejection` lost 2 knock-ons that were valid only through `alsoValid: "any"` (the accepted exception) |
| Suspected false positives on clean cases | 0/30, with checks and probe-only |
| Could-not-verify | with checks 2/60: `todo-api/clean-add-dependency` (checks ran and passed; app behaviour not checked; the checks-only line counts it) and `notes-app/clean-dependency-not-installed` (expected). Probe-only 3/60 (the 3 dependency cases) |
| Outcomes | with checks: caught 24, missed 4, ok 30, could-not-verify 2. Probe-only: caught 13, change-only 5, missed 9, ok 30, could-not-verify 3 |
| Fast checks | latency median 3.3 to 4.1 s, max 36 to 37 s (`todo-api/bug-logger-drops-next`, killed at the 30 s adaptive limit); reference results from the cache 79/84 |
| Recall by stage | probes only 0, checks only 10, both 13, neither 4 (the four `ts-utils` bugs the fast checks miss by design) |
| Run time | v1 about 8 to 9 minutes; v0 `--no-checks` about 190 s |

Recall by tag (with checks / probe-only):

| Tag | Values |
|---|---|
| Severity | high 12/12 / 10/12, medium 8/10 / 2/10, low 3/5 / 1/5 |
| Category | crash 9/9 / 7/9, hang 2/2 / 2/2, startup 4/4 / 4/4, wrong-result 5/7 / 0/7, input-handling 1/2 / 0/2, data-integrity 2/3 / 0/3 |
| Layer | route 11/11 / 6/11, middleware 1/1 / 1/1, data 5/8 / 1/8, startup 4/4 / 4/4, cli 2/3 / 1/3 |
| Probe type | generated-http 13/13 / 8/13, generated-cli 1/1 / 1/1, startup 4/4 / 4/4, needs-custom-probe 5/9 / 0/9 |

Notes for reading it:
- Check recall comes from suites far more thorough than typical projects: 67 and 70 tests for two small apps, where many real projects have few or no tests. Every eval summary therefore reports recall both ways, and probe-only is the figure that later tasks (Task 8 first) must raise.
- **"Behaviour changed, tests not updated" is a real finding category.** A clean change that alters tested behaviour without updating the tests makes the project's own tests go red. The corpus's 10 such clean cases update their tests, as a careful agent would. Task 8's judge should label this "intended change, tests need updating", not a regression.
- The corpus is self-written and small (0 false positives in 30 clean runs still allows a real rate of several percent). These numbers are for comparing engine changes, not for product claims.

**Previous baseline (corpus v0, `e3da626`, `20261203T031327Z-93f08f5e`):** recall 11/20, precision 15/15, 0/42 false positives; outcomes caught 11, change-only 5, missed 4, ok 22. The v1 corpus's 42 v0 cases still give exactly this under `--no-checks`.

**History:**

| Date | Engine commit | Results | Recall | Precision | FP per 100 | Change from the previous row |
|---|---|---|---|---|---|---|
| 2026-11-30 | `9283e64` (Task 5) | `20261201T030556Z-4ba930b0` | 11/20 | 15/15 | 0/42 | First baseline. The two refactor cases showed `only-in-new`/`only-in-reference` verdicts (13 and 12 probes), with no findings |
| 2026-12-01 | `1177833` work in progress (Task 5b reference) | `20261201T231959Z-73631cca` | 11/20 | 15/15 | 0/42 | Mounted routers resolved: both refactor cases all `same` with their base apps' probe sets (8 and 9); every other case unchanged |
| 2026-12-01 to 12-02 | Task 6, 6b, 6c verification runs | `20261201T235000Z-a743b07f`, `20261202T010036Z-9a21163e`, `20261203T024523Z-f2c1c766` | 11/20 | 15/15 | 0/42 | No per-case change (outcomes, findings, probes, verdicts) |
| 2026-12-02 | `e3da626` (Tasks 6b and 6c) | `20261203T031327Z-93f08f5e` | 11/20 | 15/15 | 0/42 | Baseline for corpus v0 until 2026-12-06. Identical per case to the 6c verification run |
| 2026-12-03 | `d541440` (Task 6d with Revisions 1 and 2) | `20261203T155153Z-8ba4a14a`, `20261203T230712Z-913f589c` | 11/20 | 15/15 | 0/42 | Matches the current baseline per case (outcomes, findings, probe verdicts), so the baseline stays `e3da626`. A Revision 1 run (`20261203T160740Z-fb2ad0aa`) differed in 2 cases (a start timeout, and a CLI probe timeout counted as a false positive); first put down to load, found on 2026-12-06 to be the Mac's idle sleep; it's not counted |
| 2026-12-06 | `8aa1778` (Task 7, Revisions 1 to 3) | `20261207T015439Z-945a9b4d` (v1), `20261207T014636Z-f6f9e041` (v0 `--no-checks`) | 23/27 with checks; 13/27 probe-only | 23/23; 17/23 probe-only | 0/57 | Baseline until 2026-12-09; corpus v1 (57 cases). The 42 v0 cases are unchanged per case under `--no-checks`. Earlier Task 7 runs are not counted: bug-aware suites, and runs that spanned Mac sleep |
| 2026-12-09 | `5f7b5af` (Task 7c) | `20261210T024123Z-81f3d0a3` (v1), `20261210T023248Z-89267e08` (v0 `--no-checks`) | 23/27 with checks; 13/27 probe-only | 23/23; 15/15 probe-only | 0/57 | Baseline until 2026-12-10. v0: `ts-utils/bug-renamed-status-property` 7 findings → 1 and `todo-api/bug-post-unhandled-rejection` 3 → 1 (the accepted exception); their later probes `new-failure` → `same` after a restart; every other case identical. v1 identical per case |
| **2026-12-10** | **`98879a1` (Task 7d)** | **`20261210T233938Z-a006602f` (v1), `20261210T233122Z-51af70a6` (v0 `--no-checks`)** | **24/28 with checks; 13/28 probe-only** | **24/24; 15/15 probe-only** | **0/60** | **Current baseline; corpus v1 with 60 cases.** The 57 earlier cases are unchanged per case both ways; the 3 dependency cases meet their stated expectations (0 mismatches) |

## Backlog

| Priority | Item | Success measure |
|---|---|---|
| Done (Task 5b, `1177833`) | **Discovery resolves mounted routers.** Express: `app.use('/prefix', router)` where the router is defined in the same file or a required file (`require('./routes/x')` with `module.exports = router`). Fastify: `register(plugin, { prefix })`. Today these routes are found without the prefix (with a warning) | `todo-api/clean-router-refactor` and `notes-app/clean-plugin-refactor` show the same probes as their base apps, all `same`; every other corpus case unchanged from the eval baseline |
| Medium | **Router patterns 5b leaves unresolved**, in this order: (1) named or destructured router imports (`const { router } = require(...)`, `import { r } from`, `require('./x').router`, `module.exports = { router }`); (2) factory-built routers (`const r = makeRouter()`, `app.use('/x', build())`); then the rest from the Task 5b review (`app.route('/x').get()`, nested Fastify `register` without a prefix, dynamic `import()`, same-file Fastify plugins, `fastify-plugin`, Fastify `app.route({ url })`, tsconfig path aliases, folder `main`). Revisit after tester feedback (Task 11) | Each pattern resolves in a discovery test, and the corpus matches the eval baseline |
| High (Task 7e, spec drafted 2026-12-10; before Task 8) | **Runner command for composite test scripts.** The self-check took 334 s because Riron's `test` script is composite (`test:main && test:timing`), so related mode was off and the full suite ran by exit status on both sides. Composite test scripts are common. Add an optional recipe field (for example `checks.testRunner: ["vitest", "run"]`) naming the runner command, so related selection and per-test results work for composite scripts | With the field set, a composite-script project gets related selection and per-test verdicts; the self-check on `~/projects/riron` is measured again |
| Done (Task 7c, `5f7b5af`) | **Crash knock-on findings.** When the new version's app ends during probing, every later probe is a separate `app-ended` finding: 6 invalid findings in `ts-utils/bug-renamed-status-property`, which put v0 `--no-checks` precision at 17/23. Promoted by Sanay on 2026-12-06: precision is the KPI that matters most, and this noise hits projects with no tests | `docs/tasks/task-07c.md` §5: 1 finding in that case with checks off, v0 precision 23/23, every other case unchanged apart from the expected `todo-api/bug-post-unhandled-rejection` change, a second bug after a crash still found |
| Done (Task 7d, `98879a1`) | **Use the agent's own install.** When the lockfile changed but the project's `node_modules` already matches the new lockfile (the agent ran the install itself; check `node_modules/.package-lock.json` for npm, `node_modules/.modules.yaml` for pnpm, and the equivalents for yarn and bun), run the new version's checks with that `node_modules` and use the reference's cached results, instead of could-not-verify. No install is run by Riron | A dependency-change turn whose `node_modules` matches its lockfile gets real check verdicts; a mismatch still gives could-not-verify; tests for each package manager's marker |
| Medium | **Hold an idle-sleep assertion during an inspection.** On macOS, start `caffeinate -i -w <enginePid>` via execFile while an inspection runs; Windows and Linux equivalents in Milestone 2 task 10. Closing the lid still sleeps the Mac, so the Task 7 sleep re-run rule stays | An inspection on battery with a short idle-sleep setting completes without `suspendedMs`; the assertion ends when the engine exits |
| Medium (after Task 7d) | **Cached reference probe results.** Probes on dependency-change turns stay `could-not-verify` after 7d, because the reference app can't start without its own dependencies. Caching the reference's probe observations per reference tree (like the check cache) would let those turns be probed | A dependency-change turn with a cached reference probe set is probed and compared; the corpus is unchanged otherwise |
| Medium (after Task 7d) | **Warm the reference check cache when the reference advances**, while the project's dependencies still match it. Without this, a dependency change in the first inspection after a reference advance always misses the cache (7d §2) | The first dependency-change turn after a reference advance gets cached reference results |
| Task 11 | **Report wording for checks-only turns.** On a dependency-change turn the inspection is `could-not-verify` (probes can't run) even when the fast checks ran and passed. The user-facing report should say "checks passed; app behaviour not checked (dependencies changed)", not a bare could-not-verify | The Task 11 report shows that line for such a turn |
| Low | **Cache the eval's simulated installs by lockfile** (Task 7d's dependency cases install the changed lockfile with `npm ci --ignore-scripts` in the case's temp folder on every run, so eval runs need the network) | A second eval run of the dependency cases needs no network |
| Decide before Task 11 | **Other secret file patterns** kept out of snapshots: `*.pem`, `*.key`, `id_rsa*`, `credentials.json`, `.npmrc` with tokens. Trade-off: excluding a file the app needs (for example a local HTTPS key) can stop it starting, which turns a working check into could-not-verify | A decided list in `src/snapshot/secrets.ts`, each pattern tested, and a clear warning when a needed file is left out |
| Done (Task 5b, `1177833`) | Eval runner's "+uncommitted-changes" check runs `git status -- .` from `src/eval/`, so it only sees edits inside that folder. It should check the whole engine package | A dirty file elsewhere in `packages/engine` marks the results |

## Known limitations (carried forward)

| Since | Limitation | Plan |
|---|---|---|
| Task 7d (2026-12-10) | pnpm lockfiles with `overrides`, `patchedDependencies` or `catalogs` are `could-not-verify` on dependency-change turns: the fail-closed pnpm reader accepts only the tested top-level keys. `overrides` is common in real projects, so those turns lose fast checks | Extend the reader to these keys (each tested against real lockfiles), or revisit the YAML-dependency question |
| Task 3 | An absolute symlink inside `node_modules` (for example from `npm link`) still points into the user's real files from the run copy | OS sandbox layer |
| Task 6b note (2026-12-01) | A symlink in the project with an absolute target (for example to a secrets file elsewhere) is copied as-is into exports and run copies, so the app could follow it. Same class as the `node_modules` symlink | OS sandbox layer |
| Task 6 | Path B "delivered" may not mean seen; it can land on automated turns; one engine only | Rin panel shows "sent to Claude" with the time (Milestone 2) |
| Task 6 | Interactive permission prompts for the MCP tools not checked (all checks used `-p` with `--allowedTools`) | Check in Milestone 2 task 8 |

## Milestone 2 tasks (VS Code extension), planned

The old Spike A (transparent Tauri window) is **replaced** by task 1 below (2026-11-27). Tauri and Rust move to Milestone 4 (Riron for Mac).

| # | Task | Status | Notes |
|---|------|--------|-------|
| 1 | Extension skeleton spike | Planned | Rin animating in a sidebar webview, a status bar halo, the engine process started and stopped by the extension; tested in VS Code and Cursor. Decide the engine's Node runtime (VS Code's own via ELECTRON_RUN_AS_NODE, or a bundled Node); verify against current VS Code docs |
| 2 | Extension-to-engine connection and lifecycle | Planned | Start, restart on crash, shut down with the editor |
| 3 | packages/ui and Rin's sprite player | Planned | With the halo layers; shared by panel, dashboard and website |
| 4 | Rin panel and inbox | Planned | |
| 5 | Status bar halo and badge | Planned | |
| 6 | Dashboard tab | Planned | Webview editor tab |
| 7 | First-run flow in the extension | Planned | Workspace Trust and hook approval |
| 8 | Compliant delegation hand-off | Planned | Built on the Spike E (Task 6) findings |
| 9 | AI relay (services/relay) | Planned | Weekly allowance (start 50/install), per-IP rate limits, monthly ceiling (start $50), prompt templates held by the relay |
| 10 | Cross-platform pass | Planned | Windows and Linux CI matrix; fixes from the platform audit below |
| 11 | Marketplace packaging and publishing | Planned | VS Code Marketplace and Open VSX on every release |

## Risks (additions, 2026-11-27)

| Risk | Why it matters | Mitigation |
|---|---|---|
| Relay abuse and cost | A free hosted AI endpoint attracts misuse, and a viral spike could create bills | Relay holds the prompt templates and accepts structured data only (not a general chatbot); anonymous per-install token with a weekly allowance; per-IP rate limits; hard monthly ceiling; deterministic checks keep working when AI pauses |
| Extension platform limits | Webview restrictions, the editor must be open, VS Code forks differ | Heavy work stays in the engine process; test in each editor before claiming support; the Mac app later covers use outside the editor |
| Marketplace policy or listing changes | A rejected or delisted extension cuts off installs and updates | Publish to both the VS Code Marketplace and Open VSX; follow both policies; keep the engine usable headless |
| Electron's Node version constraints | If the engine uses the editor's Node, old or forked editors can lack APIs (for example node:sqlite) and native modules break across Electron versions | No native modules in the engine; check the runtime version at start; decide editor Node vs bundled Node in M2 task 1 |
| Anthropic policy changes | Riron's hand-off to Claude Code depends on what Anthropic permits and on Claude Code's hook and MCP behaviour | Never use the user's Claude subscription or login; only first-party paths (MCP tool, UserPromptSubmit context); re-check code.claude.com docs before each related task; clipboard fallback |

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

## Task 3 review (2026-11-19)

Subagent (Sonnet) reported 169 tests (120 main + 49 timing), no dependencies. My own checks:

- Diff: `package.json` (scripts only: `run`, test group lists), `src/index.ts` (one export). Everything else new: `src/run/{recipe,env,workspace,process,log-buffer,harness,reaper,index}.ts`, `src/cli/run.ts`, 8 test files in `test/run/`, `test/helpers/run.ts`. Lockfile unchanged.
- Read every source file and the harness, integration and reaper tests. Tests assert real behaviour: fetched bodies, env contents, exit codes and signals, pids dead, ports free, run dirs gone, repo fingerprint unchanged.
- Hard-rule greps clean: no shell, `exec(`, `execSync` or `spawnSync`; child processes only via `execFile`/`spawn` with argv (`/bin/cp`, `/bin/ps`); no git outside `run.ts`; writes only inside `<home>/runs/<runId>`.
- Deviations accepted: `ownerPid` in run.json (stops a second engine reaping the first one's live runs); strict recipe validation (unknown fields rejected); fakes never override Riron's own env keys; `removeRunWorkspace(home, runDir)`; extra CLI tests.
- Test runs: run 1 had 165/165 executed tests pass but one Vitest worker timed out starting (`test/watch/integration.test.ts`, a Task 2 file), and both typechecks were SIGKILLed. Run 2: typecheck 2/2 clean, 169/169.
- Root cause of the flakiness found: the Mac is out of memory and nearly out of disk (swap 7.4 of 8 GB used, about 60 MB RAM free, 4.4 GB disk free, 7 days uptime). The tsc crash reports say "Taskgated Invalid Signature", i.e. macOS failing the signature check at launch under that pressure. Not a Riron bug. Steps for Sanay: restart, free disk, move VS Code into /Applications (it runs translocated).

Manual checks on a real Express 4 app (`~/riron-playground-express`, `npm run dev` = `node --watch`, real `.env` with a fake-live Stripe key, `.env.example` with STRIPE_KEY and DATABASE_URL):

| # | Check | Result |
|---|---|---|
| 1 | `run --once` with a guessed recipe | Pass: recipe `npm run dev` guessed from package-lock.json; ready in 684 ms; "tree kill left nothing behind"; run dir removed |
| 2 | Long-running, probed from outside, then Ctrl-C | Pass: STRIPE_KEY was the fake, real `.env` value absent, HOME in the run dir, no env value pointing into the real home except PATH. POST changed only the run copy's seed file. All 3 processes (npm, node --watch, server) in Riron's group; all dead within 1 s of Ctrl-C; port free; run dir removed |
| 3 | Engine killed with SIGKILL, then started again | Pass: orphaned app (3 processes) still running after the engine died; next start printed "reaped stale run" and the group is gone |
| 4 | Project untouched | Pass: git status, refs, worktrees, `.git/index` hash and every file hash identical before and after |

Known limitations carried forward: an absolute symlink inside `node_modules` (e.g. `npm link`) still points into the user's real files; a tiny pgid-reuse window right after an app exits; `ps`-polled memory limit can overshoot by up to 1 s of growth; macOS only.
- Classification: **accepted with limitations.**

## Task 3b review: run harness follow-ups (2026-11-27)

Spec: docs/tasks/task-03b.md. Subagent (Sonnet) reported 183 tests. My own checks:

- Diff: `src/run/{process,harness,index}.ts`, `src/cli/run.ts`, three test files. No dependencies. Read all of it.
- Ready now needs the ready condition **and** the assigned port listened on by a process in the app's own tree (`lsof -p <tree pids>`). New status `could-not-verify` with a `reason`; `listeningPorts` in every result. EADDRINUSE on a port other than the assigned one is not retried.
- My run: typecheck clean, 183/183 (123 main + 60 timing). Hard-rule grep clean.
- Manual, `~/riron-playground-port3000` (hard-codes 3000): before the fix, log readiness reported **ready** at a dead URL. After: http readiness, log readiness and two copies all give "could not verify: the app listens on port 3000, not the assigned port N (it ignores $PORT)...". With my own server holding 3000: "could not verify: port 3000 is already in use (another copy of the app, or your own dev server)..." in 0.7 s, no retry, my server untouched.
- Manual, inherited secret: `export RIRON_TEST_SECRET=leak` in the parent shell; the engine process has it, none of the 3 app processes (npm, node --watch, server) do, and the app's /env never mentions it. Automated now too (stubbed real process.env, exact allowlist key set, CLI child).
- Memory: test strengthened; the child that grows is killed, the parent's own max RSS stayed under the limit. Mechanism: `ps` RSS sum over the tree every 1 s, then SIGTERM/SIGKILL of the tree; plus `--max-old-space-size`. No setrlimit (not enforced on macOS).
- Regression: Express playground still ready in 715 ms, clean tree kill.
- Deviation accepted: two old log-readiness fixtures now also listen on $PORT (needed under the new rule; assertions unchanged). Log readiness can take up to 500 ms longer.
- Classification: **accepted.**

## Task 4 manual check plan (2026-11-29)

On `~/riron-playground-express`:
1. **Clean baseline (from Sanay):** commit the current version, then with no working-tree changes run `diff` twice. Expected both times: every probe `same` or `noisy`, zero findings, zero changes, exit 0. Record for each run: probe count, number of noisy probes, total time.
2. Plant an uncommitted regression and run `diff`. The regression should be a suspected finding, a changed-but-healthy response should show only as a change, and noise should be ignored. Check exit codes, the timing printout, and that the project is untouched (fingerprint).
3. A dependency change gives `could-not-verify`. The inspection folder name has no colons. Retention keeps 20.

## Task 4 review (2026-11-29)

Subagent (Sonnet) reported 271 tests (198 main + 73 timing), no dependencies. My own checks:

- Diff: new `src/probe/{format,discover,generate,run,compare,report,differential,index}.ts`, `src/reference/index.ts`, `src/diff/index.ts`, `src/cli/diff.ts`; tests in `test/probe/` and `test/helpers/probe-fixture.ts`; `package.json` scripts and `src/index.ts` exports. Lockfile unchanged. Read compare, report, differential, bindParams and reference in full.
- Hard-rule greps clean: no shell or exec; the only new child-process user is `probe/run.ts` (CLI probes, argv, `process.execPath`); git only via `runGit`; writes only under `<home>/inspections/<project>/`. `exportReference` rejects revisions starting with `-` (no option injection).
- My runs: typecheck 2/2 clean, tests 271/271 twice, no tsc/esbuild crash reports.

Manual checks on `~/riron-playground-express` (Express 4, `npm run dev`), committed `a8ff27d` with added `/todos/:id` (ids `t-41`, `t-42`, plus a `servedAt` timestamp) and `/health` (`uptimeMs` and a random `requestId`):

| # | Check | Result |
|---|---|---|
| 1 | Uncommitted lockfile vs HEAD without one | Pass: "could not verify: dependencies changed; installs are not run yet", exit 2, no app started, 118 ms |
| 2 | Clean baseline, run 1 (Sanay's check) | Pass: 7 probes, all `same`, 0 noisy, 0 findings, 0 changes, exit 0, total 2276 ms (runs 842, 507, 819 ms) |
| 3 | Clean baseline, run 2 | Pass: 7 probes, all `same`, 0 noisy, 0 findings, 0 changes, exit 0, total 1623 ms (runs 533, 521, 508 ms) |
| 4 | Noise and params in the baseline | Pass: `$.uptimeMs` learned as noise; `requestId` (UUID) and `servedAt` (ISO) normalized; HOME in `/env` normalized to `<rundir>`; `/todos/:id` bound to `t-41` from `GET /todos` (not the fallback) |
| 5 | Planted: `/todos/:id` throws (500) and `/todos` hides an item | Pass: 1 suspected finding (GET /todos/:id 500 vs 200, app log attached, paths shown as `<rundir>`); 1 change (GET /todos array) listed separately; 5 same; exit 1; total 2083 ms |
| 6 | Project untouched | Pass: git status, refs, worktrees, stash, `.git/index` hash and every file hash identical; no run dirs; no app processes |
| 7 | Inspection folder names | Pass: e.g. `20261130T011704Z-69d8cdbc`, no colons |
| 8 | Retention | Pass: 26 folders (22 fake) plus 1 new gave the newest 20; the 7 oldest fakes deleted; an unrelated file and folder untouched |

Limitations carried forward:
- **Token rule over-masks hyphenated slugs that contain a digit** (e.g. `my-first-blog-post-2024-final` becomes `<token>`), which can hide a real change. Decision for Sanay.
- **Finding evidence shows the last log lines**, which for a stack trace are deep frames, not the error message ("planted regression" isn't visible). Show the first error line too (small follow-up).
- Express scan matches any `<ident>.get('/x'` (client calls, test files), giving low-value probes; visible through `referenceNotFound`. Next.js: top-level folders only, no `export { x as GET }`.
- Untested: Ctrl-C during a differential run (done 2026-11-30, see below); `--concurrency` above 1 (default 1; stays untested).
- Platform: CLI probes use `detached` process groups (same as Task 3; M2 task 10).
- Classification: **accepted with limitations.**
- 2026-11-30: Sanay decided the token rule (pure hex, or base64url with upper, lower and digit) and asked for the first error line and for discovery to skip test files: Task 4b.

## Task 4b manual check: Ctrl-C during diff (2026-11-30, committed code `3d057d8`, Express playground)

SIGINT sent to the whole process group (what Ctrl-C does), at four moments; then SIGKILL, which can't be caught, twice. App processes were found by working directory (`lsof -d cwd` under `~/.riron/runs`).

| Moment | Signal | Result |
|---|---|---|
| First run, while cloning | INT | Pass: "SIGINT: stopping", "riron diff: interrupted"; engine gone; no run folder; no app processes |
| First run, app up (3 processes) | INT | Pass: same; nothing left |
| Second run (reference B), app up | INT | Pass: nothing left |
| Third run (new version), app up | INT | Pass: nothing left |
| Second run, during the clone (before `run.json`) | KILL | No processes left; the run folder stayed. The next start left it (a folder without `run.json` is kept for 1 hour, in case its engine is still cloning). Backdated 2 h: the next start removed it. Pass, as designed |
| First run, app up | KILL | The app's 2 processes (own process group) and the run folder stayed. The next `diff` printed "reaped stale run ...", killed both and removed the folder. Pass |

Playground still clean at `a8ff27d` afterwards. Possible later improvement: write an owner marker before the clone, so a record-less folder whose engine is dead is removed at once instead of after 1 hour (only disk space is at stake, no processes).

## Task 4b review (2026-11-30)

| # | Check | Result |
|---|---|---|
| 1 | Typecheck and tests, twice | Pass: typecheck 2/2; tests 215 main + 75 timing, both times; no tsc or esbuild crash reports |
| 2 | Code review (all changed files) | Pass: `isVolatileRun` follows the rule exactly; `firstErrorLine` is computed from all lines written during the probe, before the cut to 50; it is normalized like the log lines and never affects a verdict; the test-folder skip keeps `test`/`tests` inside Next.js router roots. No existing test expectation edited |
| 3 | Hard-rule greps | Pass: no new spawn, exec, shell or write calls; no dependency or lockfile change |
| 4 | Planted throw on the Express playground | Pass: the CLI prints `error: Error: planted regression` above the stack frames; 1 suspected finding; exit 1 |
| 5 | Clean baseline after the change | Pass: 7 same, 0 findings, 0 changes, 1579 ms. The new token rule adds no noise here |
| 6 | Leftovers | Pass: playground reset to clean `a8ff27d`; no run folders |

Accepted deviation: the extra exported helper `startErrorLine` in `differential.ts`, so the fails-to-start evidence can be unit-tested; there is also a real-run test for it.

Small note (no action): the error-line pattern also matches a log line such as `lastError: null` (an identifier ending in "Error", then a colon). It only affects which line is shown as evidence.

## Session resume after the repo move (2026-11-30)

| # | Check | Result |
|---|---|---|
| 1 | `git status` | Clean at `1cd5df2` |
| 2 | Regenerated hooks-config for `~/riron-playground` | Only the forwarder path changed (`~/Desktop/projects/riron/...` to `~/projects/riron/...`); old file backed up first |
| 3 | Hooks fire (real `claude -p`, Claude Code 2.1.332, engine `watch --quiet-ms 3000`) | Pass: prompt-submit, stop, settling, settled, snapshot exported; Claude exit 0 in 4.8 s; nothing new in hook-errors.log; playground files and `.git/index` unchanged. SubagentStop not exercised this time |
| 4 | Typecheck and tests | Pass: typecheck clean; 290/290 (215 main + 75 timing); no tsc or esbuild crash reports |

## Task 5 review (2026-11-30)

Subagent (Sonnet) reported 342 tests (252 main + 90 timing), and applied the mid-task path-matching update. My own checks:

| # | Check | Result |
|---|---|---|
| 1 | Diff | Tracked changes: `.gitignore` (one line), engine `package.json` (scripts only). New: `src/eval/{types,case,corpus,score,deps,runner,index}.ts`, `src/cli/eval.ts`, `test/eval/*` (4 files), `test/fixtures/eval/`, `evals/` (2 apps, 42 cases). `pnpm-lock.yaml` unchanged; corpus-app `node_modules` gitignored |
| 2 | Code review | Read runner, deps and scorer in full. Temp copies removed in `finally`; git identity via `-c`; output only under RIRON_HOME. Matching follows the spec: `"kind": "any"` needs a probe; the probe side uses `sentPath` from `report.bindings`. Bindings come from reference A and are reused by B and new (`differential.ts`), so `sentPath` is exact. Precision prints `n/a` with no findings |
| 3 | Hard-rule greps | Pass: git only through `runGit`; one `execFile` (npm, argv, `--ignore-scripts`); no shell, exec or spawn |
| 4 | Typecheck and tests, twice | Pass: typecheck 2/2; 342/342 both times (252 + 90); existing tests unedited; no crash reports |
| 5 | Read every patch (40) and the case files | All match the descriptions; plausible agent mistakes and deliberate clean changes. Expectations match the amended spec |
| 6 | Full corpus, twice | Identical per-case outcomes and findings. 42 inspections; precision 15/15; false positives 0/42 (22 clean runs); recall 11/20 = 55 %; could-not-verify 0. About 153 s per run |
| 7 | Misses explained | The 4 `missed` are exactly the needs-custom-probe bugs; the 5 `change-only` are the wrong-result, input-handling and done-count bugs (a 200 with the wrong body is only `changed`). No needs-custom-probe bug was caught, so the "caught for the right reason" check had nothing to examine |
| 8 | needs-custom-probe bugs by hand | Pass: unknown id `t-999` 500 (known id 200); DELETE `t-42` 204 leaves only `t-41`; POST with an existing slug 201 and overwrites; `notes list` exit 1 (`--help` exit 0) |
| 9 | Untouched and leftovers | `evals/` byte-identical after the runs; no `riron-eval-*` temp folders, no run folders, no app processes |
| 10 | Ctrl-C (the subagent only read the code) | Pass: SIGINT to the process group mid-run; "riron eval: interrupted", exit 2; no app processes, temp copies or run folders left |

Accepted deviations: recipes use `startTimeoutMs: 15000` (keeps the hang cases short); a base-app guard in `todo-api` `store.create` so `bug-post-no-validation` gives 201, not a crash; empty `alsoValid` omitted; `eval:score` prints but doesn't rewrite `score.json`.

Read with care: 0 false positives in 22 clean runs is a small sample (it doesn't rule out a real rate of several percent), and the corpus was written by us, so 55 % recall is not a product number. Engine limits it shows: mounted routers and Fastify prefixes aren't resolved (refactor cases show `only-in-new`/`only-in-reference`, no findings); wrong 200 responses can't be judged until Task 8.

Classification: **accepted.**

## Task 5b review (2026-12-01)

Subagent (Sonnet) reported 357 tests (264 main + 93 timing) and no changed expectations. My own checks:

| # | Check | Result |
|---|---|---|
| 1 | Diff | Only `src/probe/discover.ts` (325 lines changed), `src/eval/runner.ts` and their two test files. No dependency or lockfile change. Existing tests: discover.test.ts only gained lines; runner.test.ts changed only its import lines |
| 2 | Code review | Read the discovery diff in full. Mounts resolve only to files already in the scanned set (never outside the project or into skipped folders); same-file routers prefix only routes on that receiver; a mounted file's routes are emitted only with prefixes; prefix composition with a cycle and depth guard (3, max 20 prefixes); unresolvable mounts keep bare routes plus a warning. `scanExpressRoutes` export removed (no users). The runner's dirty check now walks up to the package root |
| 3 | Hard-rule greps | Pass: no exec, spawn, shell or write calls added |
| 4 | Typecheck and tests, twice | Pass: 2/2 clean; 357/357 both times; no crash reports |
| 5 | Corpus vs eval baseline | Pass: `~/.riron/evals/20261201T231959Z-73631cca`, 154.4 s. All 42 outcomes and findings identical to the baseline; the other 40 cases have identical probe sets and verdicts. `todo-api/clean-router-refactor`: 13 probes with only-in-* became 8, all `same`, the same probe set as `clean-baseline`. `notes-app/clean-plugin-refactor`: 12 became 9, all `same`, the same set. Results marked `+uncommitted-changes` (the change in `src/probe` is now seen) |
| 6 | Express playground, clean | Pass: 6 routes, 7 probes, all `same`, 0 findings, exit 0 (as Task 4b) |

Accepted extras: `.js` falls back to `.ts` (TypeScript ESM); new warnings for computed prefixes and unresolved Fastify prefixes; `use('/x', mw, router)` resolves.

Still unresolved (stays bare, with a warning where one applies): named or destructured router imports, `module.exports = { router }`, routers from factories or calls, `app.route('/x').get()`, Fastify `register` without a prefix (nested), dynamic `import()`, same-file plugins, `fastify-plugin`, `app.route({ url })`, tsconfig path aliases, and folder `main`. A text scan, so mounts inside comments still count.

Classification: **accepted.** The eval baseline is unchanged; after the commit, the new run is the reference for the two refactor cases.

## Task 6 review (2026-12-01)

Subagent (Sonnet) reported 446 tests (321 main + 125 timing). Its two one-off timing failures and a 779 s run happened under memory pressure (2.5 GB swap in use, eval running alongside). My own checks:

| # | Check | Result |
|---|---|---|
| 1 | Diff | Modified: `package.json` (scripts `handoff` and `mcp-config`, timing lists), `src/home/index.ts`, `src/index.ts`, `src/server/index.ts`, `src/watch/index.ts`, `src/hook/riron-hook.ts`. New: `src/handoff/*`, `src/mcp/{riron-mcp,config}.ts`, `src/cli/{handoff,mcp-config}.ts`, tests. Lockfile unchanged; 5b files untouched |
| 2 | Code review | Forwarder prints only for UserPromptSubmit plus 200 plus valid, non-empty text of at most 10,000 characters; never `decision`, always exit 0. Server answers prompt-submits one at a time (promise queue). Path B appends the delivery before answering. Hand-off text: fixed instruction with no re-run or verify promise, fenced and sanitized evidence, probe as data. MCP server: ids must match `^h-[0-9a-f]{8}$` (no traversal), project from `CLAUDE_PROJECT_DIR` or cwd up to `.git`, writes only `mcp.log` and `deliveries.jsonl` |
| 3 | Hard-rule greps | Pass: no exec, spawn or shell in the new code; no `claude` invocation; writes only under the Riron home (atomic link or rename for records, `O_APPEND` for the log) |
| 4 | Typecheck and tests, twice | Pass: 2/2 clean; 446/446 both times, 97 s and 98 s; no crash reports |
| 5 | Eval | Pass: the subagent's run `20261201T235000Z-a743b07f` has the same 42 outcomes, findings, probe sets and verdicts as the 5b reference |
| 6 | Setup | `~/riron-playground-express` had no `.claude/`, so there was nothing to back up; hooks added from `hooks-config`; `mcp-config`'s printed command (name after the options, `--` separator) worked as printed: "✔ Connected", local scope in `~/.claude.json`, no `.mcp.json` |
| 7 | Path A (real Claude Code 2.1.332, `-p`, `--allowedTools "mcp__riron__*"`, acceptEdits) | Pass. Unrelated prompt: Claude didn't call Riron's tools (it read files with Bash and noticed the planted line itself). "Check Riron for findings and fix them": ToolSearch, then `list_findings`, `get_finding`, Edit removing the planted line; `server.js` back to HEAD; one `mcp` delivery logged; the next `diff` gives 0 findings, 7 same. Claude said it couldn't re-test (server start needed approval). `initialize` from `claude-code 2.1.332` with protocol `2025-11-25`; the server starts with every session and gets SIGINT on exit |
| 8 | Path B (engine `watch`, `--debug`) | Pass. Unrelated prompt: the debug log shows `Hook UserPromptSubmit success` with `hookSpecificOutput.additionalContext`; the engine logged `delivered h-46295a0a to session 8b19b338…`; Claude explained the finding by id unasked and tried to fix it (blocked by default permissions). Second prompt: nothing delivered, finding not mentioned; one `prompt` line in the log |
| 9 | Prompt latency (forwarder timed directly) | Pass: no pending finding median 71 ms (max 101, n=20); pending median 74 ms (max 93, n=10, all delivered with the right id); engine down median 72 ms (max 81, n=10), no stdout, exit 0 |
| 10 | Failure modes | Pass: engine SIGKILLed 4 s into a Claude turn: Claude exit 0, result normal, only `ECONNREFUSED` in hook-errors.log. MCP server on a project with no Riron folder: "No accepted Riron findings for this project", unknown id gives `isError`, nothing created. Duplicate accept refused |
| 11 | Cleanup | `claude mcp remove riron -s local`: not in `mcp list`; `mcp get riron`: "No MCP server named riron". `.claude/` removed; planted line removed; both records withdrawn; files byte-identical to before; refs, worktrees and stash unchanged; no Riron processes left |

Two playground `.git` changes, explained:
- `.git/index` was rewritten at 18:58:20 by my own `git status` during cleanup (a stat refresh after I edited `server.js`); contents are identical to HEAD.
- **5 new loose objects come from Riron's snapshots** (see "Snapshot objects" below). This is not Task 6 behaviour.

Deviations accepted: `--finding` is 1-based; records also hold `summary` and `withdrawnAt`; accept of n or empty exits 0 with "Nothing was written"; `get_finding` has `readOnlyHint: false` (no prompt seen with the allow rule; interactive prompting not checked).

Limitations: "delivered" may not mean seen (deadline or socket loss after logging); Path B can land on automated turns; one engine only; a crash-truncated log line merges with the next one; `promptId` is never recorded (the hooks docs list a `prompt_id` input field; small follow-up); interactive permission prompts for the MCP tools not checked (all runs used `-p`).

MCP protocol work (for the Milestone 2 SDK decision): `riron-mcp.ts` is 423 lines, about 130 of them protocol (framing, initialize and version negotiation, dispatch, errors, EOF and signal shutdown). Revision 2025-11-25 implemented; spec "latest" is 2026-07-28 (no `initialize`; such clients fall back after -32601 on `server/discover`). Left out, which the SDK would give: argument schema validation, pagination, cancellation, progress, `listChanged`, a pre-initialize state machine, resources and prompts, the 2026-07-28 revision.

Classification: **accepted with limitations.**

## Snapshot objects (found 2026-12-01, pre-existing since Task 1)

Snapshot capture (`src/snapshot/capture.ts`) runs `git add -A` and `write-tree` with a temporary index but the repository's own object database, so each snapshot writes unreferenced loose objects into the user's `.git/objects` (blobs of changed and untracked files, and trees). Branches, index, refs and worktrees are untouched, and `git gc` prunes such objects eventually, but it is still a write inside the user's repository, and the snapshot also captured an untracked `.claude/settings.local.json`. Task 1's manual check didn't look at objects. Approved as Task 6b (2026-12-01). Proposed fix: run the snapshot's git commands with `GIT_OBJECT_DIRECTORY` set to a Riron-owned object folder and `GIT_ALTERNATE_OBJECT_DIRECTORIES` set to the repository's objects (read existing, write new to Riron), then a test that the repository's object folder is byte-identical after capture and export. Done in Task 6b; timestamps are handled by Task 6c.

## Task 6b review (2026-12-02)

Subagent (Sonnet) reported 467 tests (341 main + 126 timing) and one changed existing test (`capture-export` "removes its temp index": now disposes the capture before asserting the folder is empty; not weakened). My own checks:

| # | Check | Result |
|---|---|---|
| 1 | Diff | 14 source files (`git/run.ts`, `snapshot/{capture,export,cleanup,types,index}.ts`, new `snapshot/{object-store,secrets}.ts`, `run/env.ts`, `server/events.ts`, `watch/index.ts`, `diff/index.ts`, `cli/{snapshot,run}.ts`) and tests. Lockfile unchanged |
| 2 | Code review | `secrets.ts` is the one list (`FAKE_ENV_FILES` moved there, imported by `env.ts`); `isSecretPath` checks every segment, case-insensitive; pathspecs cover files and folders named `.env` or `.env.*`. `object-store.ts`: alternates from `--git-common-dir` plus `info/alternates`; per-capture `.objects-*` (0700); `disposeSnapshot` only removes `.objects-*`; stale cleanup after 1 hour. All four engine callers (`diff`, `run`, `snapshot`, `watch`) dispose in `finally`; eval goes through `diffProject` |
| 3 | Hard-rule greps | Pass: no exec, spawn or shell; git only through `runGit` (new `input` option for `update-index --stdin`) |
| 4 | Typecheck and tests, twice | Pass: 2/2 clean; 467/467 both times (100 s, 98 s) |
| 5 | Eval | Subagent run `20261202T010036Z-9a21163e`: all 42 outcomes and findings identical (only a random port in one `reason` differs) |
| 6 | Secrets end to end (throwaway copy of the playground, `.env` un-ignored, plus `config/.env.production`) | Pass: `diff` warns "secret files not snapshotted: .env, config/.env.production"; under that run's Riron home, 0 secret files, 0 files containing the real Stripe key or `REALSECRET2`; `.env.example` exported; the app's `/env` showed `STRIPE_KEY=riron-fake-…` in both runs; no `.objects-*` left |
| 7 | Leftover secrets in `~/.riron` from before the fix | None found (0 outside cached `node_modules`, 0 inside). Earlier playgrounds had `.env` gitignored |
| 8 | Playground `.git` (whole common dir; `diff` twice with an uncommitted change and an untracked file; no `git status` between listings) | **Content: 0 changes** (no new objects; before 6b, the Task 6 check found 5). **Timestamps: 6 of 47 files touched** (existing loose objects). No `.objects-*` left |
| 9 | Timestamp behaviour reproduced in throwaway repos | Loose repo: 29 existing objects had their mtime updated by one capture. Packed repo: the `.pack` file's mtime updated. Git "freshens" any object it finds already present so `gc` won't prune it; it does this through alternates too, and has no setting to turn it off. Without alternates: 0 files in `.git` changed |
| 10 | Cost of removing the alternates (5,000 files, 20 MB, packed repo; `add -A` plus `write-tree`, 3 runs each) | With alternates: 192 ms, Riron object dir 16 KB. Without: 2.4 s, Riron object dir 20 MB (temporary; deleted after export) |

Follow-up (small): older tests that never dispose their captures leave about 13 `.objects-*` folders in the OS temp folder per suite run (26 after two runs, which I removed). Make those tests dispose.

Classification: **accepted, pending the timestamp decision.** If option B is chosen, a small revision (6c) removes the alternates for capture, and the manual `.git` check is repeated with timestamps.

## Task 6c review (2026-12-02)

Subagent (Sonnet) reported 506 tests (376 main + 130 timing). My own checks:

| # | Check | Result |
|---|---|---|
| 1 | Diff | New `src/snapshot/{store,store-guard}.ts`, rewritten `object-store.ts`, `test/global-setup.ts` (Vitest teardown that fails the run on any store, lease or trash leftover in the OS temp folder), `test/snapshot/{store,flow}.test.ts`; capture, export, cleanup, types, reference, diff, watch, CLIs and `runGit` adjusted. Alternates removed everywhere (only the env scrub of both variables remains). Lockfile unchanged; `package.json` changes are test lists only |
| 2 | Code review | Lease protocol as specified: a capture writes its lease, then checks the purge marker; a purge writes the marker (O_EXCL), then counts live leases (dead pid or older than 1 hour are removed); rename to `objects.trash-*`, then delete. Stale markers (older than 10 minutes) cleared. Guards in one module with named constants (50 MB, 3× tree, 7 days, 2 GB, 5 GB). `disposeSnapshot` releases the lease first and never throws from housekeeping |
| 3 | Hard-rule greps | Pass: no exec, spawn or shell in snapshot code; no `GIT_ALTERNATE_OBJECT_DIRECTORIES` set anywhere |
| 4 | Typecheck and tests, twice | Pass: 2/2 clean; 506/506 both times (108 s, 105 s); no leftovers in the OS temp folder |
| 5 | Eval | Subagent run `20261203T024523Z-f2c1c766`: 42 outcomes, findings, probe sets and verdicts identical to `20261202T010036Z-9a21163e` |
| 6 | `~/riron-playground-express`, full listing of the git common dir (path, type, mode, size, sha256, mtime in ns, every file and folder), `diff` twice with an uncommitted change and an untracked file, no git command of mine between listings | Pass: 0 of 81 entries changed. Store `objects/` 44 KB, no leftover leases |
| 7 | Packed throwaway copy (`git gc`, one `.pack`), same check | Pass: 0 of 40 entries changed (6b touched the `.pack` mtime here) |
| 8 | `~/riron-playground`, real Claude Code turn (2.1.332) under `watch` | Pass: prompt-submit, stop, settle, capture (tree already exported, so the export was skipped); 0 of 82 entries changed; no leases left; engine stopped cleanly |

Measurements (subagent; 3 runs, median/max): 5,000-file packed repo (20.5 MB of blobs): capture only 2.73 s first (empty store), 0.56 s second (no change), 0.56 s third (one changed file); capture plus export 3.41 s, 1.29 s, 1.19 s; store 15.8 MB (19.7 MB on disk) after the first and the third. This repo (261 files): 0.25 s, 0.09 s, 0.09 s capture; store 0.5 MB; its git common dir byte-identical, mtimes included. `disposeSnapshot` with guards: about 40 ms (5,000 files), about 10 ms (this repo).

Accepted deviations: the lease is taken right after `rev-parse --show-toplevel` (a read; `objectRoot` depends on the repo root); `ls-files` for the secret warning runs as a plain read of the repository; extra low-disk wording when another purge is running; `disposeSnapshot` returns `{ warnings, purged }`. Several existing tests changed only where they asserted 6b's per-capture folder or lacked a temp root (listed in the subagent report; none weakened).

Notes: the low-disk floor uses real `statfs` in tests that don't inject it, so tests that run `diff`, `watch` or CLI children would see a purge warning below 5 GB free (7.9 GB free now). The purge-versus-capture ordering rests on the protocol argument plus one stress test (3 parallel captures against a purge loop), not a proof. `disposeSnapshot` walks every project's store when the global budget is checked; fine at today's sizes, worth watching.

Classification: **accepted.**

## Task 6d review, first pass (2026-12-03)

Subagent (Sonnet) reported 535 tests (402 main + 133 timing). It ran the corpus in a temp home because its auto-mode classifier denied the real-home run. My own checks:

| # | Check | Result |
|---|---|---|
| 1 | Diff | New `src/snapshot/export-retention.ts`, `src/eval/retention.ts` and tests; `store.ts` helpers shared (`createExclusive`, `errorCode`, `isDead`, `listLiveLeases(dir, now, pidOf)`, `takeMarker(markerPath)`), with 6c's tests unchanged. Lockfile unchanged; `package.json` adds `eval:pin` |
| 2 | Protocol | `acquireExport` takes the lease, then checks the marker, backs off and retries (as `acquireStore` does). Retention takes the marker, then lists leases, then renames. The both-sides comment is present, including the gap Sanay found. Test 4b uses `afterMarker` and `afterListing` hooks with three deterministic cases; the subagent confirmed it has teeth by disabling the marker check (A, C and the timeout tests fail) |
| 3 | Ordering (Sanay's check) | Pass: `diffProject` records `latestSnapshot` after the new export, then `exportReference` records `latestReference`, then retention runs; `watch` records state before retention (its lease is released first, so state alone protects the newest). The `snapshot` CLI exports only to a user-chosen destination, so no retention (accepted deviation) |
| 4 | Lease age (Sanay's check) | **Not guaranteed:** export leases use the shared 1-hour `LEASE_MAX_AGE_MS` and nothing refreshes them; recipe validation has no upper bound on `maxRunMs` or `startTimeoutMs`. Revision 1 adds a 5-minute heartbeat in `diffProject` and the `run` CLI |
| 5 | Typecheck and tests, twice | Pass: 2/2 clean; 535/535 both times (114 s each); global setup clean |
| 6 | Eval in the real home | Pass: `20261203T155153Z-8ba4a14a`, 155.4 s; 42 cases identical to the baseline (outcomes, findings, probe verdicts); "retention: nothing to remove"; 11 result folders; pinned baseline present |

Pre-existing race found by the subagent: `cleanupIncompleteExports` deletes exports still marked `.riron-incomplete` even while another process builds them. Fixed in Revision 1 (skip when a live lease exists; my call, since leases make it a one-line check).

Accepted decisions and deviations: pinned folders don't count toward the 20; retention runs once per `diff`, at the end of `exportReference`; the eval-deps cleanup only touches `deps/<name>-<12hex>`; `exports.state.json` read-merge-write can lose a concurrent update (worst case a slightly older export is protected); one existing expectation (`watch/integration` folder count) now excludes `exports.*`.

Manual checks are pending until Sanay restarts the Mac (swap at 4.8 of 6 GB during these runs).

## Task 6d review, Revision 1 (2026-12-03)

| # | Check | Result |
|---|---|---|
| 1 | Code | `startLeaseHeartbeat`: 5-minute `unref`'d interval (`LEASE_HEARTBEAT_MS`, asserted at most a quarter of `LEASE_MAX_AGE_MS`), no overlapping beats, a failed lease file logged once and skipped, `stop` idempotent, `activeLeaseHeartbeats()` counter for tests. `diffProject` starts it after the new-export lease, adds the reference lease, and stops it first in the outer `finally`; the `run` CLI starts it after `useExport` and stops it in the `finally` around the app's lifetime. `cleanupIncompleteExports` skips tree ids with a live lease |
| 2 | Typecheck and tests | Typecheck 2/2 clean. Run 1: 543/543 (407 + 136), 115 s. Run 2: 542/543, 206 s; `test/probe/cli.test.ts` "--probes reads a probes file; --reference picks the revision" failed (a Task 4 test 6d didn't touch) and passed 4/4 when rerun alone. Treated as load-related |
| 3 | Corpus `20261203T160740Z-fb2ad0aa` | **Inconclusive (machine under load):** 289 s instead of about 155 s. Two cases differ from the baseline: `todo-api/bug-post-unhandled-rejection` could-not-verify ("the reference did not start (start-timeout)", 78 s), and **a false positive** on `notes-app/clean-baseline` (`notes --help` timed out with SIGTERM in the new version only, 60 s). 6d doesn't touch probing or comparison, and the same code matched the baseline 15 minutes earlier (`20261203T155153Z-8ba4a14a`). To be rerun after the restart. **Cause, found 2026-12-06:** not load, but the Mac's idle sleep. `pmset -g log` shows it cycling between maintenance DarkWakes (about 45 s) and sleep for the whole run (11:07:40–11:12:29 local): sleeps 11:07:52→11:08:57 (65 s), 11:09:41→11:10:09 (28 s), 11:10:54→11:11:52 (58 s), 11:12:37→. That's about 150 s asleep, which matches 289 s against about 155 s. The 78 s start timeout and the 60 s CLI probe timeout each span a sleep gap |

Accepted deviation: `RIRON_LEASE_HEARTBEAT_MS` (positive integers only; otherwise the 5-minute default) lets the `run` CLI child-process test see a refresh; it's a test hook in shipped code. Nit: no lower bound, so a user could set 1 ms. The reference lease isn't covered by the heartbeat only while the reference export is being created (seconds).

**Engine finding (for Task 10), corrected 2026-12-10:** the false positive observed here (`notes --help` timing out in the new version only) was caused by the **Mac's idle sleep**, not by load: `pmset -g log` shows the machine cycling between sleep and maintenance wakes throughout that run (see row 3). Sleep is now handled by awake-time limits on every check, start, run and probe timer (Task 7 Revision 2 and Revision 3), and by the rule that re-runs a check that slept. The gate's repeated runs (plan: "the reference must pass and the new version must fail … on repeated runs") still guard against timing flakes in general, but **no load-only false positive has been observed**. Track flakes in the flake-rate KPI.

## Task 6d review, Revision 2 and final checks (2026-12-03, after Sanay's restart)

Revision 2 (found by Sanay): `exportSnapshot` built exports in place (`.riron-incomplete` inside the final folder) and `useExport` only checked `existsSync`, so a second user of the same tree id could clone a half-built export (pre-existing since Task 4; parallel inspections share the reference tree). Now `useExport` builds into `.export-tmp-<treeId>-<random>` under its lease and renames into place; on `EEXIST`/`ENOTEMPTY` it deletes its temp folder and uses the existing, complete export; a final-name folder that still has `.riron-incomplete` counts as missing (rebuilt by the user whose lease name sorts first; others wait, so two users can't block each other); `cleanupIncompleteExports` removes `.export-tmp-*` older than 1 hour with no live lease; `RIRON_LEASE_HEARTBEAT_MS` has a 1,000 ms floor.

| # | Check | Result |
|---|---|---|
| 1 | Code review of `useExport` | Pass: complete export used; leftover rebuilt by the lowest lease name only; temp build then atomic rename; a lost race deletes the temp folder and looks again; on error the temp folder is removed and the lease released |
| 2 | Typecheck and tests | Run 1: 550/550 (414 + 136). Run 2: one failure in `test/handoff/cli.test.ts` "list shows … deliveries from the log" (a Task 6 test), passed 5/5 alone. **Cause found:** the test assumed `listRecords` returns the two records in acceptance order; both can share a `createdAt` millisecond, and then the sort falls back to the random id. Test-only fix (by me): pick the records by `via`. Then typecheck 2/2 clean and 550/550 twice (115 s each) |
| 3 | Corpus `20261203T230712Z-913f589c` | Pass: 153.2 s; all 42 cases identical to the baseline (outcomes, findings, probe verdicts); "retention: nothing to remove"; 13 result folders; pinned baseline present. This replaces the load-affected Revision 1 run |
| 4 | `~/riron-playground-express`: full `.git` listing; 12 `diff` runs on distinct uncommitted changes, run 6 as two `diff`s started together on the same tree (shared new and reference exports) | Pass: every run exit 0; the parallel pair both exit 0 with 0 suspected findings (no spurious fails-to-start or could-not-verify); exports 9 before, 10 after (trimmed), with `latestSnapshot` and `latestReference` from `exports.state.json` both present; no `.export-tmp-*`, `exports.trash-*`, purge marker or leases left; `.git` 0 of 81 entries changed (timestamps included); `server.js` restored and the playground clean |
| 5 | Pinned eval baseline | Present after eval retention ran. With 13 folders, retention had nothing to remove, so the pin itself is covered by the unit tests, not by this run |

Accepted deviations: lease-name tie-break for a leftover incomplete folder; `exportReference` has a test-only `beforeBuild` option; one existing expectation changed (the `run` CLI heartbeat test uses `RIRON_LEASE_HEARTBEAT_MS=1000` because of the new floor).

Classification: **accepted** (6d with Revisions 1 and 2).

## Task 7 review (2026-12-04)

Subagent (Sonnet) reported 688 tests (515 main + 173 timing); both corrections applied (one run copy per version in the order build → typecheck → lint → test, recorded in the cache fingerprint; removed tests only for selected-and-missing tests or deleted files). My own checks:

| # | Check | Result |
|---|---|---|
| 1 | Diff | New `src/checks/` (types, scripts, changed, normalize, compare, cache, execute, run, format, index), `src/run/command.ts`, `src/cli/check.ts`, tests and fixtures; `evals/` v1 (`ts-utils` with its own lockfile: TypeScript 5.9.3, Vitest 5.1.2; `node:test` suites in both v0 apps). Root `package.json` and `pnpm-lock.yaml` unchanged; engine `package.json` adds the `check` script and test lists |
| 2 | Code review | `listTree` uses `runGit` with no `objectDir` for the reference and the store for the new tree; no alternates, nothing copied. `runCommand` spawns with an argument array, no shell, in its own process group. §3a rules, the multiset, the removed-tests rule and the order-in-fingerprint match the spec |
| 3 | Typecheck and tests, twice | Pass: 2/2 clean; 688/688 both times (171 s, 166 s); swap rose to 3.9 GB |
| 4 | Corpus v0 cases with `--no-checks` (`20261205T024250Z-fc3590a2`, `20261205T024431Z-400edc03`) | Pass: all 42 cases identical to the baseline (outcomes, findings, probe verdicts), so the probe stage is unchanged |
| 5 | Corpus v1 with checks (`20261205T024852Z-bb2f961e`, 250 s) | Identical per case to the subagent's final run (3 runs stable). Recall 18/27 = 66.7 %, precision 20/20, false positives 0/30 clean runs, could-not-verify 0; fast-check latency median 1.1 s, max 17.2 s; reference cache hits 79/84 = 94 %. The 9 non-catches are the designed ones: `ts-utils/bug-table-rounds-mean` (related-mode limit), `bug-weakened-test`, `bug-test-script-skips-failing-test`, `bug-unused-variable-no-lint-script`, `todo-api/bug-delete-wrong-items` and `notes-app/bug-cli-list-empty-tags` (no test covers them), and three change-only |
| 6 | Throwaway copy of `~/riron-playground-express` with a `node:test` suite | Pass: clean change gives `test: same-pass`; second run gives `same-pass (cached reference)`; planted throw gives `test: new-failure (cached reference, exit code 1)`, `probes: skipped (fast-check failure)`, 1 suspected finding, exit 1; `.git` 0 of 88 entries changed |
| 7 | Self-check on `~/projects/riron` (temp home, harmless uncommitted change; HEAD as the reference) | Pass: build same-pass (15.0/14.5 s, about 235 MB), typecheck same-pass (0.3/0.4 s), lint absent, test same-pass (124/170 s, **peak 712 MB**, under the 2 GB limit, so no memory finding), 0 findings. **Latency 334 s** (no cache; Riron's `test` script isn't a plain runner command, so the full suite runs by exit status on both sides). `.git` 0 of 355 entries and working tree 0 of 354 changed (timestamps included); no run copies or processes left |

Accepted deviations: root-level-only `*.md` for triage (a nested `README.md` runs; stricter than the spec); Vitest "missing snapshot" detected by the `.snap` file lacking the key; runner detection needs a plain `vitest`/`jest` test script; status-mode flake guard re-runs the whole script; exit codes 129–159 counted as `killed-externally`; a script present in only one version gives could-not-verify plus the script-changed signal; the eval shares one temp check cache per app per run; `ts-utils` base has one known type error and one known failing test (for `same-fail`); peak memory sampled every 500 ms.

Open decisions (for Sanay): (1) the subagent's scorer rule (a `check-regression` on a bug case with no check expectations counts as caught); (2) a reference retry before caching a failing reference result; (3) the full-suite fallback on the new version (deleted source file, config change, over 200 files); (4) the subagent made the v0 apps' new tests tolerant of what v0 clean cases change (no `/stats` route test, any 4xx on invalid input, an `items` envelope) after seeing false positives.

Notes: the self-check's 334 s is far above the 90 s small-project target, but Riron isn't a small project and the run was uncached with a non-plain test script; a second run would reuse the reference results (new side about 185 s). Swap kept rising during these runs.

## Task 7 review, Revision 1 (2026-12-05)

| # | Check | Result |
|---|---|---|
| 1 | Scope | Root `package.json` and `pnpm-lock.yaml` unchanged. All three clean-case patches now change both `server.js` and `test/routes.test.js` (checked for half-applied edits from the interrupted run) |
| 2 | Typecheck and tests, twice | Pass: 694/694 both times (518 + 176), output to files |
| 3 | v0 cases with `--no-checks` | Pass: 42 cases identical to the baseline `20261203T031327Z-93f08f5e` (outcomes, findings, probe verdicts) |
| 4 | Corpus v1 (`20261206T003753Z-aee7b719`) | Outcomes and findings identical to the subagent's final run `20261205T235925Z-f3cc1c9c`: recall 23/27 = 85.2 %, precision 23/23, false positives 0/30, cache hits 79/84; by stage: probes only 0, checks only 10, both 13, neither 4 (the designed `ts-utils` misses) |
| 5 | **Hangs** | **Fail: the run took 1,678 s (normally about 250 s).** `notes-app/bug-version-wrong-path`'s new-version `test` check took 876 s (normally about 0.5 s) and `ts-utils/bug-weakened-test` took 469 s. The subagent's final run had the same pattern on different cases (`todo-api/bug-stats-missing-field` 924 s, `notes-app/bug-missing-named-export` 294 s). The 876 s exceeds Riron's 10-minute default `test` timeout, so either the timeout plus the status-mode flake re-run added up, or the timeout didn't fire. The corpus `node:test` suites have almost no timeouts (`node:test` has none by default) |
| 6 | **Strict-test fairness** | The subagent wrote the strict suites knowing the planted-bug list, and they catch all 20 v0 bugs. Most tests are what a careful developer would write from the routes and README, but a few are worded around one bug's edge (for example "DELETE … removes only that todo", "remove deletes exactly one", "notes list … with "-" for a note without tags", "a taken slug … keeps the existing note unchanged"). Check recall is therefore an upper bound. Decision for Sanay |

**Data point kept:** bug-aware suites (written with the planted-bug list in view): 20/20 v0 check catches; overall v1 23/27 (checks only 10, both 13). To compare with the blind suites.

Accepted: recall by stage uses a "probe shadow run" (when checks skip the probes, the eval runs the probe stage alone on the same change; never scored as the run); `check-regression` entries can name a test (matched against the finding's `file::name` items); both reference attempts (and a re-verification) are recorded in the cache entry.

## Task 7 Revision 2: blind suites (2026-12-05)

**Blindness: verified.** From the blind subagent's tool log (16 calls: 15 shell commands, no file-tool reads): every command `cd`s into `~/riron-blind/<app>`; no access to the repo, git, `evals/cases/` or eval results. Outside references, all benign: its own scratch files in the shared session scratchpad (a backup of `data/` for its integrity check, a server log and pid; it read nothing else there), `/tmp/x.pid`, and `../` only for `../lib/text.js` and the sibling `../todo-api` inside `~/riron-blind`. Its report also lists base-app quirks it chose not to assert (for example notes-app's `x-served-by` header never sent; `slugify` splitting at accents; todo-api ignoring invalid `PATCH` input).

**Blind suites:** todo-api 67 tests (store 27, routes 31, lib 9), notes-app 70 (store 9, text 14, routes 35, CLI 12); `node --test --test-timeout=10000`; ephemeral ports, bounded readiness, awaited stop, child and request timeouts; 5/5 passing runs in about 2.3 s each. Copied into `evals/apps/{todo-api,notes-app}/test/` (only the `test` script changed in each `package.json`).

**Dry run against every v0 patch** (outside Riron, `npm test` on a temp copy): the blind suites fail on **all 20 v0 bug cases** (`bug-logger-drops-next` hangs until each test's 10 s timeout), the same 20/20 as the bug-aware suites, so these planted bugs are easy for any behaviour-based suite. The three approved clean-case patches were regenerated against the blind tests (`/stats` test now expects 404 and the PATCH and DELETE tests count through `GET /todos`; 422 with the new message; `{ items, total }`) and pass 68/68, 68/68, 71/71. **Seven more clean cases break the blind suites** (exact shapes, log lines, help text): todo-api `clean-priority-field` (12 failing tests), `clean-slug-field` (12), `clean-stats-timestamp` (3), `clean-logger-format` (2), `clean-health-request-id` (1); notes-app `clean-served-at` (2), `clean-help-text` (1). Decision for Sanay: same rule as the three (a careful agent updates tests in the same change), or keep them as they are (they'd score as false positives).

## Task 7 Revision 2: part A (2026-12-05)

**Cause of the 876 s, corrected:** not a hanging test suite (my earlier reading was wrong) but **the Mac sleeping**. `pmset -g log`: sleep 19:13:15 → 19:27:53 (878 s) matches `notes-app/bug-version-wrong-path` (876 s); sleep 19:29:27 → 19:37:09 (462 s) matches `ts-utils/bug-weakened-test` (469 s, a normal `same-pass` run stretched by sleep). `runCommand`'s single `setTimeout` can't fire during sleep, so it fired on wake and the run was reported as `riron-timeout`; `performance.now()` counted the sleep. The flake re-run wasn't involved. The subagent reproduced the timeout and flood behaviour with a synthetic hanging fixture (4 s and 5 s limits: killed at 4,003 ms and 5,001 ms); a real sleep can't be reproduced in a test, so that part rests on the log and the matching durations.

**Changes:** `runCommand` measures the limit in awake time (about 1 s ticker; a gap over 5 s counts as suspension), reports `suspendedMs` and a warning, and `durationMs` excludes sleep; stdin `'ignore'` and continuous pipe draining were already in place and are now tested (60 MB flood). Adaptive new-version limit `min(configured, max(30 s, 5 × reference))` (`adaptiveTimeoutMs`), stored and printed (`test: new-failure (hang: killed at 30 s; reference 0.5 s)`); the §3a hang rule is judged against it; the flake re-run runs under the same limit, and if it doesn't finish the first-run failures stand with a note; attempts carry `endReason` and are printed. 15 new tests (scaled-clock 30 s hang, simulated 120 s sleep, flood, adaptive limits, hung re-run).

**My checks:** sleep log matches; code read (`command.ts` ticker, `adaptiveTimeoutMs`); typecheck and tests twice, 709/709 (523 + 186), run with `caffeinate -i`. Accepted: "cached reference" means any reference result that ended normally in this inspection; with `--concurrency` above 1 the configured limit may apply.

**Open:** a check that ran across a sleep keeps its verdict, with a note only (decision for Sanay). Eval runs from now on use `caffeinate -i`.

## Task 7 Revision 3 (2026-12-06, Sanay's decisions)

- **Seven more clean cases** (`todo-api`: `clean-priority-field`, `clean-slug-field`, `clean-stats-timestamp`, `clean-logger-format`, `clean-health-request-id`; `notes-app`: `clean-served-at`, `clean-help-text`) failed the blind suites. Decision A: each patch also updates its tests, as a careful agent would, and ground truth stays clean. For the v1 baseline: "behaviour changed, tests not updated" is a real finding category (the project's tests do go red), and Task 8's judge should label it "intended change, tests need updating", not a regression.
- **Sleep, decision A:** a new-version `new-failure` or `flaky` that saw sleep is re-run once; if the re-run sleeps too, `could-not-verify`. Reference side: a reference attempt that slept and failed or timed out is never cached; the existing retry decides; two slept attempts give `could-not-verify`.
- **Probe stage:** `startTimeoutMs`, `maxRunMs`, HTTP probe and bin probe timeouts used plain `setTimeout`. They move to the same awake-time measurement in this revision (spec §C, with a size limit; otherwise the first item of the next task).
- **6d run `20261203T160740Z-fb2ad0aa`:** its two differences were the Mac's idle sleep, not memory pressure (see the Task 6d review, Revision 1, row 3).
- **Recall two ways**, from now on in the baseline and every eval summary: with checks (the headline v1 figure) and probe-only ("what a project with no tests gets"). The blind suites (67 and 70 tests for two small apps) are far more thorough than typical projects, many of which have few or no tests. **Probe-only is the figure Task 8 must raise.**
- Spec: `docs/tasks/task-07.md` "Revision 3". Subagent started 2026-12-06; no corpus runs until the final code.

### Task 7 Revision 3 review (2026-12-06)

| # | Check | Result |
|---|---|---|
| 1 | Seven clean patches | Each patch's code hunks are identical to the committed ones; only test files were added to the patches. Removed test lines are all replaced by the new behaviour, nothing is skipped or deleted; new tests cover the new field or format (`generatedAt`, `servedAt`, slug, priority, request id, help sections, log line). `/stats` and `GET /notes/:slug` deep-equal the rest of the body without the new timestamp. Subagent: every patched app passes `npm test`, every patch applies to a pristine copy; corpus validation passes |
| 2 | Code read | `src/run/awake-timer.ts` (shared ticker, used by `runCommand`, the start and max-run limits, HTTP and bin probes), `src/checks/sleep.ts` (`decideReference`: a passing retry is trusted; otherwise a failing run that did not sleep is the evidence; none gives `could-not-verify`, not cached), `sleepRerun` in `src/checks/run.ts` (once per check, same copy, scope and limit; flake guard applied to the re-run). Subagent's own calls, accepted: a slept re-run that passes keeps the pass; first run slept and retry failed without sleep, the retry is the evidence; `HTTP_REQUEST_TIMEOUT_MS` (readiness poll, retried) and `FOREIGN_PORT_MS` left as they are |
| 3 | Hard-rule greps | No shell strings or `exec`; the only file write in the changed files is the existing app log in Riron's run folder; no raw `setTimeout` or `AbortSignal.timeout` limits left in the probe stage |
| 4 | Typecheck and tests twice (`caffeinate -i`) | Clean; 738/738 both times (537 + 201; 709 before, 29 new). Two expectations changed on purpose (the recall label in the scorer and CLI tests) |
| 5 | v0 `--no-checks` (`20261207T003126Z-75734bb2`, 192 s) | **The 42 v0 cases are identical to the baseline `20261203T031327Z-93f08f5e`** (status, outcome, findings, probe verdicts). First v0 run that includes `ts-utils`: 13/27 caught, precision 17/23, because `ts-utils/bug-renamed-status-property` crashes the server and the 6 probes after the crash each report `app-ended` as a separate finding, scored invalid. 0/30 false positives on clean cases |
| 6 | v1 twice (`20261207T004037Z-30269468` 551 s, `20261207T004916Z-bad719c4` 519 s) | Both: caught 23, missed 4, ok 30; precision 23/23; recall with checks 23/27 (85.2 %), probe-only 13/27 (48.1 %); 0/30 false positives; cache 79/84; latency median 3.9 and 4.1 s, max 37 s. The two runs differ only in the reference time in one finding's text (2.5 s vs 2.8 s) |
| 7 | v1 against `20261206T003753Z-aee7b719` | Two cases differ, both still valid catches. `notes-app/bug-version-wrong-path`: "timed out after 600 s" becomes "exit code 1" (engine: awake time; that run spanned a sleep). `todo-api/bug-logger-drops-next`: "exit code 1" becomes "hang: killed at 30 s; reference 2.5 s" (suites: the blind tests wait for each hanging request until the 10 s per-test timeout; engine: the adaptive limit kills at 30 s). The 7 patched clean cases stay `ok`. Wall-clock 9 minutes, not the 4 I estimated: the blind suites are bigger (check latency per app: todo-api 121 s, was 60; notes-app 156 s; ts-utils 71 s) |
| 8 | Leftovers | No stray app processes. Five `riron-repro-*` folders (228 KB each) in `$TMPDIR` from part A's hang repro on 2026-12-05, not from these runs |

Runs pinned in `~/.riron/evals/pinned.txt`. `evals/README.md`: the apps' test script corrected to `node --test --test-timeout=10000`, with a note on the blind suites.

## Task 7c review (2026-12-09)

| # | Check | Result |
|---|---|---|
| 1 | Diff | 8 `src` files (`probe/{run,compare,report,differential}.ts`, `cli/diff.ts`, `eval/{types,runner}.ts`), 6 test files, new `test/helpers/restart-fixture.ts`. No docs, corpus or `package.json` changes; no new dependency |
| 2 | Code read | `restartLoop` in `differential.ts`: a restart point is a new start (fresh run copy, `probes.slice(next)`, `stopOnCrash`) followed by a fresh reference start that runs exactly the probes the new segment ran, both with reference-a's fixed paths; at most 2 points; cap, failed restart and failed reference restart make the rest `not-run`. `compareRun`: probes after a restart are compared with the fresh reference; noise still from the a/b pair; `not-run` decided before any comparison and never a finding. `stopOnCrash` is opt-in, so the reference runs keep the old behaviour (reference crashes out of scope) |
| 3 | Subagent's own calls, accepted | Spec test 2 uses a 500 for the second bug (a changed body is only `changed`, not a finding); the reference restart starts after the new segment, so if it fails, the new segment (and any second crash in it) becomes `not-run`, while the first crash finding stays; probe shadow runs don't carry `restarts` (not scored) |
| 4 | Hard-rule greps | No shell strings, `exec`, file writes or raw timers added in `src` |
| 5 | Typecheck and tests twice (`caffeinate -i`) | Clean; 755/755 both times (542 + 213; 738 before, 17 new). No existing expectation changed |
| 6 | v0 `--no-checks` `20261210T015903Z-f0f7a6ea` (196 s) vs baseline `20261207T014636Z-f6f9e041` | **Precision 15/15 = 100 %, 0 invalid** (was 17/23); recall 13/27 unchanged; 0/30 clean false positives. Two cases differ, both as expected: `ts-utils/bug-renamed-status-property` 7 findings → 1 (`GET /chunk`), its 6 later probes (4 HTTP, 2 bin) `new-failure` → `same` after one restart; `todo-api/bug-post-unhandled-rejection` (the accepted exception) 3 findings → 1, `DELETE` and `PATCH /todos/:id` → `same` after one restart. Every other case identical. The spec's "23/23" was my arithmetic slip: removing the 6 invalid knock-ons leaves 17 valid, and the accepted exception removes 2 more valid ones, so 15/15 |
| 7 | v1 twice, `20261210T020722Z-6a75e40e` (499 s) and `20261210T021545Z-6c025c69` (503 s) | Both identical per case to the baseline `20261207T015439Z-945a9b4d` apart from the reference time in one finding's text (2.4 s vs 2.6 s and 2.5 s). Caught 23, missed 4, ok 30; precision 23/23; cache 79/84; latency median 3.4 to 3.6 s |
| 8 | Leftovers | No app processes, no Riron temp folders |

## Task 7d review (2026-12-10)

| # | Check | Result |
|---|---|---|
| 1 | Stray `npm install` in the repo root by the subagent (a relative-path mistake, twice) | It deleted what npm created. I checked that nothing was damaged: `git status` clean apart from the task files; root importer is `.: {}`, so the root `node_modules` holds only pnpm's own folders; `.modules.yaml` and `.pnpm/lock.yaml` unchanged since Nov 19; 45 `.pnpm` entries intact; no `node_modules/.package-lock.json`; the copied pnpm fixtures are byte-identical to the real files. Only the root `node_modules` folder mtime changed. Response: the new CLAUDE.md hard rule (package managers only in throwaway temp folders, absolute paths) and an `assertUnderTmpdir` guard before each npm call in test 12 |
| 2 | Code read | `verifyInstall` (`src/checks/install.ts`, 271 lines) never throws or writes: any error, unknown construct or version gives not verified. npm: hidden lockfile entry by entry (version, resolved, integrity, no extras, platform-skipped optionals), versions on disk, the mtime rule, and the lockfile root matching `package.json`. pnpm (`src/checks/pnpm-lock.ts`, 275 lines): `lockfileVersion '9.0'` only; exactly one environment document (by exact shape) plus one dependency document; only the 5 tested top-level keys; semantic comparison of settings, importers, packages and snapshot keys; every importer's direct dependencies on disk; `.modules.yaml` up to 5 s older (approved). `run.ts`: on a dependency-change turn the reference comes only from the cache; uncached checks are `could-not-verify`; the re-verification rule gives `could-not-verify`; new results are cached under the new tree |
| 3 | Package-manager calls | Only `src/eval/deps.ts` (`npm ci --ignore-scripts`, eval-owned folders). The engine's checks and probes never install |
| 4 | Spec test 12 (real offline npm install, postinstall writing into its own folder, npm 11.19.1) | npm writes the hidden lockfile about 7 ms after the scripts, so the result is "matches"; no limitation today. The test asserts whichever branch occurs |
| 5 | Typecheck and tests twice (`caffeinate -i`) | Clean; 838/838 both times (617 + 221; 755 before, 83 new) |
| 6 | v0 `--no-checks` `20261210T041113Z-9e150a62` (199 s) vs baseline `20261210T023248Z-89267e08` | **All 57 existing cases unchanged.** The 3 new cases are `could-not-verify` (probes can't run on dependency-change turns, and checks are off). Precision 15/15; 0/30 clean false positives; **probe-only recall 13/28** (the new bug is catchable only by the fast checks) |
| 7 | v1 twice, `20261210T041928Z-3f84b31f` (494 s) and `20261210T042748Z-f9ed1fcd` (500 s), vs baseline `20261210T024123Z-81f3d0a3` | **All 57 existing cases unchanged** apart from the reference time in one finding's text. New cases as expected: `todo-api/clean-add-dependency` could-not-verify with checks ran (npm verified) and 0 findings; `todo-api/bug-add-dependency-breaks-route` caught by `check-regression` (npm verified); `notes-app/clean-dependency-not-installed` could-not-verify, checks could-not-verify ("slugify is in the lockfile but not in node_modules/.package-lock.json"), 0 findings. 0 expectation mismatches. Recall with checks 24/28; precision 24/24; 0/30 clean false positives; could-not-verify 2/60; checks-only verifications 1; cache 82/86 |
| 8 | Leftovers | No app processes, no Riron temp folders; all pinned eval folders present |

## Platform audit of Tasks 1 to 3 (2026-11-27)

Not fixed yet; fixes go in Milestone 2 task 10 unless marked. "M1 risk" means it bites a Milestone 1 tester; every item is only an M1 risk if a tester is not on macOS (recommendation: M1 testers on macOS).

| # | Area | macOS/Unix assumption | Breaks on | Risk |
|---|---|---|---|---|
| 1 | Process-tree kill | `process.kill(-pgid)` and `detached: true` process groups; SIGTERM then SIGKILL | Windows (no process groups; SIGTERM is a hard kill; no graceful stop) | M2. Windows needs `taskkill /T /F /PID` via execFile, or a Job Object (native, avoid) |
| 2 | Process listing and memory limit | `/bin/ps -A -o pid=,ppid=,pgid=,rss=` | Windows (no ps); Linux works with procps ps | M2. Windows: PowerShell `Get-CimInstance Win32_Process` or `/proc` on Linux |
| 3 | Listening-port check (Task 3b) | `/usr/sbin/lsof` | Windows; Linux often lacks lsof | M2. Linux `/proc/net/tcp` plus `/proc/<pid>/fd`, Windows `Get-NetTCPConnection` |
| 4 | Run copies | `/bin/cp -c -R` (APFS clone) | Linux (`cp --reflink=auto` only on btrfs/xfs) and Windows: a full copy of node_modules, slow and disk-heavy | M2, design question: copy, reflink, or link node_modules |
| 5 | Spawning package managers | `spawn('npm', ...)` with no shell | Windows: npm, pnpm and yarn are `.cmd` shims, and Node refuses to spawn `.cmd` without `shell: true` (EINVAL since the 2024 fix for CVE-2024-27980) | M2. Resolve the package manager's JS entry and run it with node, keeping no-shell |
| 6 | Signals in CLIs and engine shutdown | `SIGINT`/`SIGTERM` handlers | Windows (SIGTERM never delivered) | M2. The extension stops the engine by an IPC message, signals only as fallback |
| 7 | App environment allowlist | Unix names only (`HOME`, `TMPDIR`) | Windows apps need `SystemRoot`, `PATHEXT`, `COMSPEC`, `TEMP`/`TMP`, `USERPROFILE`, `APPDATA`; without `SystemRoot` even Node crypto fails | M2. Per-OS allowlist |
| 8 | File modes | `0o600` token, `0o700` home; the token mode check `chmod`s if not `0o600` | Windows ignores POSIX modes (stat reports 0o666), so the check "fixes" every time and protects nothing | M2. Rely on the user-profile ACL on Windows and say so |
| 9 | Snapshot temp index starts empty | Modes and symlinks come from the file system | Windows (`core.filemode=false`, `core.symlinks=false`): exec bits are lost and symlinks become text files, so the snapshot tree differs from HEAD for those files | M2. Seed the temp index with `git read-tree HEAD` first (also enables stat reuse) |
| 10 | Git on Windows | No `core.longpaths`; line endings follow the user's `core.autocrlf` | Windows: exports under `~/.riron/snapshots/<name>-<hash>/<40-hex treeId>/` add ~90 characters, so deep paths can pass the 260-character limit | M2. Add `core.longpaths=true` to the hardening config on Windows; reference and new both use the same eol rules, so diffs stay consistent |
| 11 | fs.watch recursive (settle) | FSEvents on macOS is cheap | Linux: Node implements recursive watch by walking the tree and adding an inotify watch per directory, including node_modules, before our ignore filter runs; slow on big projects and can hit `fs.inotify.max_user_watches` (ENOSPC) | M2. Watch with node_modules and .git pruned, or poll git status |
| 12 | Forwarder path in hooks-config | `process.execPath` plus the repo's `src/hook/riron-hook.ts` | Everywhere once shipped: extension folders are versioned (`.../riron.riron-1.2.3/`) and the editor's Electron path changes on update, so hooks break on every update; Electron also needs `ELECTRON_RUN_AS_NODE=1`, which a hook entry can't set without a shell | M2 task 1/7. Copy the forwarder to a stable `~/.riron/bin/` and decide the runtime. Fine for M1 (dev only; regenerate after a Node change) |
| 13 | Path handling | Mostly `path.join/resolve/sep`; `removeRunWorkspace` compares paths case-sensitively | Windows and case-insensitive volumes: a differently cased path is refused (safe direction) | M2, low |
| 14 | Deleting run copies | `rm -rf` while processes may hold files | Windows: open files make deletes fail with EBUSY until the tree is dead | M2. Retry deletes after the kill |
| 15 | Native modules | None in the engine (zero runtime deps; only `node:` imports) | n/a | No risk. Native binaries exist only in dev tools (tsc 7, esbuild via tsx, Vite's rolldown/lightningcss/fsevents), never shipped |

## Follow-ups

- ~~**Repo on iCloud Desktop (2026-11-30)**~~: done. Repo moved to `~/projects/riron` on 2026-11-30 (out of iCloud). The commit had failed with "index.lock write error: Operation timed out"; the retry worked and `git fsck` was clean.
- **Native binaries killed by macOS:** 7 crash reports on 2026-11-18 (`tsc` and `esbuild`), all "SIGKILL (Code Signature Invalid)", though the signatures verify. Affects `pnpm typecheck` and anything run through tsx (the `watch`, `snapshot` and `hooks-config` CLIs). Next step before Task 3: try a fresh reinstall (`pnpm install --force`) and see whether the kills stop. If not, options are TypeScript 5.x (plain JS) and running CLIs via Node type stripping instead of tsx; both are dependency or architecture changes, so ask Sanay.
  - 2026-11-19: ran `pnpm install --force` (no package changes, 43 reused). After that: typecheck 6/6 clean, no new tsc/esbuild crash reports; full suite 80/80 once; `test:main` 66/66 three more times. One `pnpm test` run before those stopped after 4 of 8 files with no error output kept, and I couldn't reproduce it. Likely memory pressure (8 GB, 2.8M pageouts, about 9 s worker startup, 90% of test time is TS transform). Watching it; if it recurs, capture the log and consider Vitest `isolate: false`.
  - 2026-11-19 later: kills came back (2 typechecks, plus a Vitest worker start timeout). Crash reports say "Taskgated Invalid Signature". Cause: memory and disk exhaustion (swap 7.4/8 GB, 4.4 GB disk free). Fix is on the machine side (restart, free disk), not in the repo.
  - 2026-11-28, after Sanay's restart: swap 580 MB (was 6.3 GB), 53% memory free, but disk still 98% full (5.2 GB free, then 4.8 GB). Two full cycles: typecheck passed once and was SIGKILLed once (crash report `tsc-2026-11-28-173919.ips`, "Taskgated Invalid Signature", killed 21 s into the run, responsible process Electron, i.e. the translocated VS Code). Tests 183/183 both times; worker startup still about 8 to 9 s. tsc alone: 6/6 clean. Not gone: it happens under load. Suspects: VS Code running translocated, and the nearly full disk. Next: move VS Code to /Applications and free disk to 20 GB or more; if kills continue, propose TypeScript 5.x (plain JS) for typecheck (a dependency change, needs approval).
  - 2026-11-29: Sanay freed disk (14 GB free, 93%) and moved VS Code to /Applications (no longer translocated; still version 1.94.0, needs updating). Two full cycles: typecheck 2/2 clean, tests 183/183 twice, no new tsc/esbuild crash reports, no kills in the logs. Looks fixed; keep watching. Worker startup is still about 8 s per test file.
  - 2026-12-03: Sanay freed about 50 GB more: 46 GB free (76% used). Disk pressure should no longer cause flaky tests or `tsc` kills. Memory pressure still can (8 GB RAM; 3.4 of 4 GB swap in use today; the Task 6 subagent's slow, flaky timing run coincided with high swap and a parallel eval). Keep running the eval and the test suite one at a time.

## Decisions log

Product decisions, 2026-11-27 (from Sanay; plan re-exported with them):

- **AI strategy:** default AI is hosted by Riron through a relay (Milestone 2) with a weekly free allowance per install (start 50) and a hard monthly ceiling on the total bill (start $50). At the ceiling, hosted AI pauses and deterministic checks continue. Unlimited AI comes from a local model or the user's own API key. The relay holds the prompt templates; the app sends structured data only.
- **Never use the user's Claude subscription** (Free, Pro or Max credentials) for Riron's AI work or for delegation. Anthropic doesn't permit third-party products to route requests through them (code.claude.com/docs/en/legal-and-compliance). Never use unofficial "free GPT" proxies.
- **No accounts at launch.** Installs get an anonymous relay token in Milestone 2.
- **Code access:** Riron reads the project folder locally. No uploads, no GitHub access. Only excerpts of changed code leave the Mac, and only for AI inspections.
- **Milestone 1 changes:** Task 4 adds deterministic route, page and CLI probes (no AI). Task 6 re-scoped to the MCP-tool and UserPromptSubmit-context hand-offs (no `--resume`/`-p`). Task 8 compares DeepSeek, gpt-oss-120b and Qwen; about one combined call per inspection.
- **CLAUDE.md rules (2026-11-27):** the model never writes expected values or shell commands (probes are JSON data run by the harness); never claim more safety than is built.

**Extension-first front end, 2026-11-27 (from Sanay; plan re-exported, docs/riron-brand.md added).** Milestone 1 continues unchanged and headless.

1. The front end is a VS Code extension in TypeScript (`apps/vscode-extension`), not a Tauri/Rust shell. Rin lives in a sidebar webview panel with its own activity-bar icon; a halo icon sits in the status bar with an unread-count badge; the inbox is inside the panel; the dashboard is a webview editor tab, not a localhost website.
2. The engine is unchanged: a separate Node process, started and supervised by the extension. Nothing heavy runs in the extension host. The extension connects to the engine over the local token-protected connection; webviews talk only to the extension, by messages, under a strict content security policy.
3. Distribution: one extension package published to the VS Code Marketplace and Open VSX on every release. No DMG, notarization or Apple account for now; updates come through the marketplaces.
4. Platforms: Mac, Windows and Linux through the extension. Built and tested on macOS first, but the engine must be cross-platform. New engine code is written platform-neutral from now on, and anything that can't be is flagged.
5. The project is the open workspace (no folder picker, no macOS folder-permission prompt). Runtime checks run only in workspaces VS Code trusts (Workspace Trust) and that the user marks as trusted in Riron.
6. API keys are stored in VS Code SecretStorage, not the macOS keychain.
7. Delegation is unchanged and compliant: Riron never runs Claude Code. Accepted findings reach it through a local MCP tool Riron provides, or as next-prompt context via the UserPromptSubmit hook. Riron listens to Claude Code's hooks, so it works with Claude Code in the terminal or in its VS Code extension.
8. Rust and Tauri are deferred to a later "Riron for Mac" app (Milestone 4) with floating Rin on the same engine, for terminal-only users.
9. Repo layout gains `apps/vscode-extension`, `apps/mac` (later), `apps/website`, `packages/ui` (React components and Rin's sprite player) and `services/relay` (Milestone 2). Folders are created only when a task needs them.

- **Task 5 decisions (2026-11-30, from Sanay):** corpus apps may use Express 4 and Fastify 5, pinned in their own lockfiles (no Riron dependency change); eval code lives in `packages/engine/src/eval/`; v0 reports suspected precision and suspected false positives per 100 inspections, with the confirmed KPIs printed as `n/a` until the gate (Task 10). Spec amendments: hang and crash cases accept side-effect findings (`alsoValid: "any"`), `"kind": "any"` for wrong-result, input-handling and data-integrity bugs, needs-custom-probe bugs name the revealing request, and the summary prints completed clean runs next to the false-positive rate.
- **Task 5b and 6 decisions (2026-12-01, from Sanay):** Task 5b (mounted routers) goes before Task 6. Task 6 uses a hand-rolled MCP server for the spike; its report says how much protocol work that took, and the official SDK is revisited in Milestone 2. The forwarder may print `hookSpecificOutput.additionalContext` for UserPromptSubmit only (added to CLAUDE.md). Hand-off text makes no promise of re-running (fix verification isn't built). Both paths append to one `deliveries.jsonl`; nothing rewrites a record to add a delivery. Riron's hooks may be added to `~/riron-playground-express` for the Task 6 manual checks (back up `settings.local.json` first). After them, `claude mcp remove riron` there unless Sanay says to keep it.
- **Milestone 2 hand-off direction (2026-12-01, from Sanay):** Path B (next-prompt context) is the primary hand-off; Path A (MCP) stays as the pull option. Because Path B is invisible in Claude Code's transcript, the Rin panel must show "sent to Claude" with the time for each delivered finding. Revisit the official MCP SDK in Milestone 2, given the 2026-07-28 spec revision (no `initialize`; Riron's hand-rolled server implements 2025-11-25).
- **Task 6b approved (2026-12-01, from Sanay), next and high priority:** snapshot objects go to a Riron-owned object folder with the repository's objects as a read-only alternate; secret files (`.env`, `.env.*` except `.env.example`, `.env.sample` and `.env.template`) never enter a snapshot even when not gitignored; record `promptId` from the hook's `prompt_id`. From now on every manual project-untouched check includes `.git/objects/`.
- **Task 6b decisions (2026-12-01, from Sanay):** spec approved and delegated. `.env.template` stays allowed alongside `.env.example` and `.env.sample`, as one list in `src/snapshot/secrets.ts`, shared with the run harness's fake values.
- **Object timestamps: option B (2026-12-02, from Sanay), as Task 6c.** Capture uses no alternates; `GIT_OBJECT_DIRECTORY` is a persistent Riron-owned store per project (`<home>/snapshots/<projectFolder>/objects`), reused across captures. Reason against accepting timestamp updates: backup and sync tools (Time Machine, iCloud) re-copy touched files, often the repository's large pack file, after every agent turn. "Never modify" holds for timestamps too; CLAUDE.md now says so explicitly. Reference exports stay read-only against the repository. Commit 6b and 6c together after 6c is verified, then make the single eval baseline.
- **Task 6c approved (2026-12-02, from Sanay)**, including the lease protocol, plus disk guards: a global budget across all project stores (default 2 GB; least-recently-used stores purged first, other projects before this one, never one with a live lease) and a low-disk floor (free space on the Riron home under 5 GB purges this project's store after export, with a warning). Task 6d (export retention) goes before Task 7.
- **Task 6d approved (2026-12-02, from Sanay):** keep the newest 10 exports per project or stay under 1 GB of exports per project, whichever keeps fewer, always keeping in-use exports, the newest snapshot export and the current reference export. The 1 GB is a named constant, overridable in tests. Budgets stay separate (option A): the 2 GB global budget covers object stores only. Tasks 6b and 6c committed together (approved 2026-12-02).
- **Task 6d spec approved (2026-12-03, from Sanay)**, with one fix: export users must also check `exports.purge` after taking their lease (release, wait 100 ms, retry up to 30 s, like `acquireStore`). My draft let retention check for a lease, find none, and rename the export while a user leased and confirmed it in the gap. A deterministic test pauses retention after its lease check.
- **Task 6d verification additions (2026-12-03, from Sanay; no changes mid-run):** (1) Lease age vs. inspection length: leases older than `LEASE_MAX_AGE_MS` (1 hour) are dropped even with a live pid, but `diffProject` holds export leases for the whole inspection. Preliminary reading of the code: with defaults, each run is capped by `maxRunMs` (10 minutes from spawn) and the three runs are sequential, so about 30 minutes plus clones; but recipe validation accepts any positive `startTimeoutMs` and `maxRunMs` (`src/run/recipe.ts`, no upper bound) and probes may set up to 5 minutes, so under 1 hour is not guaranteed. Unless the review shows otherwise, request a heartbeat (`diffProject` touches its lease files before each run) as a 6d revision, and note it for Task 7 (dependency installs). (2) Confirm `exports.state.json` is written before retention runs on every path (snapshot export, `exportReference`, `watch`, the `snapshot` CLI). Sanay restarts the Mac and closes heavy apps before the manual checks.
- **Task 7 decisions (2026-12-04, from Sanay):** scanners out (7b runs them only when already installed); no installs (backlog item for the agent's own install, high priority, right after Task 7); corpus v1 approved with changes (related-mode limit case, script-skip bug, flaky clean case, TypeScript 5.x in `ts-utils`, a v0 `--no-checks` run before the new baseline); triage narrowed to added or modified `*.md`, `LICENSE*`, `CHANGELOG*`, `docs/**/*.md` only; flake guard plus kill and timeout rules; a 30-minute bound for check timeouts only. Spec changes: changed files by `ls-tree` on each tree in its own object database (never alternates); the reference's full test suite cached once per tree, with related tests on the new version compared by name; test-weakening signals (script changed, removed tests, newly skipped) recorded, never findings; new-version kills and timeouts judged against the reference's duration and peak memory; a missing snapshot for a new test isn't a finding; TypeScript diagnostics as a multiset, build and typecheck merged; Node version from the run's stripped `PATH`; a memory-limit kill of Riron's own suite in the self-check is a finding about the default limit.
- **Task 7 corrections (2026-12-04, from Sanay; sent to the running subagent):** (1) "removed tests" in related mode counts a reference test only if its file was run in the new version and the test is absent from that run, or its file was deleted; unselected test files contribute nothing (test: one source change with 10 test files gives `removed tests: 0`). (2) One run copy per version, checks in a fixed order build → typecheck → lint → test, and the reference cache produced under the same order (recorded in the entry; a different order is a miss). Added to the review checklist: confirm both in code and in the report.
- **Task 7 decisions (2026-12-04, second round, from Sanay):** scorer option B (explicit `check-regression` entries, with the test name for `ts-utils`; blanket rule removed); reference retry accepted with both runs recorded, plus re-verification of a cached reference failure when the new version shows it fixed; full-suite fallback accepted; strict corpus tests (option B), written from each app's own behaviour with a one-line justification per test, and the three clean-case patches updated to change their tests too; recall by stage in the eval summary; the v1 baseline will record that the corpus tests were written by us. New backlog item (high): a recipe runner command for composite test scripts. Task 11: measure fast-check latency on a real small project.
- **Task 7 decisions (2026-12-05, from Sanay):** fairness option B, a physically blind rewrite of the v0 test suites (a fresh subagent given only copies of the apps outside the repo, no tests, cases, results or git history), with hang fixes built in; the PM integrates the suites and updates the three clean-case patches. Hang revision: determine what happened to the 876 s run, check `runCommand` (stdin ignored, pipes drained, flake re-run bounded), and an adaptive new-version timeout of `max(30 s, 5 × reference duration)` capped by the configured one. Both subagent runs start at the beginning of a fresh usage window. The v1 baseline notes that check recall comes from blind suites.
- **Task 7 Revision 2 launch (2026-12-05, from Sanay):** blind copies moved to `~/riron-blind/{todo-api,notes-app}` with `BRIEF.md` (macOS clears `/private/tmp` on restart); blindness verified afterwards from the blind subagent's tool log (every path read and every command with its working directory; any access outside `~/riron-blind/` means the suites aren't blind, and Sanay is told). Order: part A (hang fix, adaptive timeout, unit tests, no corpus runs) runs alongside the blind writer; after the PM integrates part B, v0 `--no-checks` once and v1 twice, on the final code and suites only.
- **Milestone 1 testers are macOS-only** (2026-11-29). The engine's macOS-only parts (platform audit below) are fixed in Milestone 2 task 10.

Earlier decisions:


- Snapshots: temp index + `git add -A` + `write-tree`, exported with `read-tree` + `checkout-index --prefix` into a plain Riron-owned folder. No worktree registration. Exports are the durable copy (git gc may prune unreferenced objects).
- Stop is the only trigger; SubagentStop is logged only. Hook always exits 0 fast.
- Playwright uses its version-pinned browser.
- Node 24 LTS for development.
- esbuild install script denied in pnpm-workspace.yaml.
- The plan's master copy is the Claude Doc; docs/riron-plan.md is a Markdown export of it. Later decisions recorded here override it.
- Hook body limit 1 MB, not 256 KB (my call, 2026-11-18): `last_assistant_message` and expanded pasted prompts can exceed 256 KB, and a rejected prompt-submit would lose its cancel. One constant, easy to change.

## Pre-commit checks for Task 1 (2026-11-18)

- `git add -A --dry-run`: 30 files, all source, config and docs. node_modules is ignored; no dist, coverage, .DS_Store or ~/.riron paths.
- Secret grep over those files: only test fixtures (`SECRET=1` in a throwaway repo). The lockfile has no registry URLs or auth tokens.
- Hard-rule grep: one `execFile` (in `src/git/run.ts`), no git calls elsewhere, writes only to temp dirs, the export dest (refused inside the repo) and the cleanup root. Dev dependencies only.
- `.node-version` (24) added, approved.
- Remote `origin` is github.com/SanayKoth/riron, reachable and empty.

## Non-code work

- Rin's final sprites (artist undecided)
- Extension icon
- Website (apps/website; see docs/riron-brand.md)

## Test machines

- **Sanay's Mac:** MacBook Air, 8 GB RAM, 8 cores, macOS 26.6.2. The primary development and Milestone 1 machine. Disk: 46 GB free of 228 GB (76% used) on 2026-12-03, after Sanay freed about 50 GB (it was 97% full, 7–8 GB free). Memory is still tight: 3.4 of 4 GB swap in use on 2026-12-03.
- **Sanay's Windows PC (RTX 4060, i5-13400F, 16 GB RAM):** the Windows test machine for Milestone 2 task 10 (cross-platform pass) and the local-model test machine for Task 8. Exact GPU memory, free disk and Windows version to come.

## Open items for Sanay

- Node 24: done 2026-11-18. fnm 1.39.0, Node v24.22.3 default, corepack enabled, pnpm 12.21.0, `pnpm install` up to date. I ran typecheck (clean) and tests (24/24) on Node 24 myself. The run took 92 s against 53 s on 25 (mostly transform time); re-time on the next run. Node 24 type stripping verified: a `.ts` file runs with no warning, about 55 ms startup. Note: my tool shell doesn't load .zshrc, so I run commands via `zsh -i -c`.

- **SQLite storage choice (decide before storage is built):** checked 2026-11-27. `node:sqlite` (`DatabaseSync`, no native module) works on our Node 24.22.3 (SQLite 3.54.1, no experimental warning) and inside Cursor 3.29.9's runtime (Electron 43.8.4, Node 24.22.1, run with ELECTRON_RUN_AS_NODE). Current VS Code 1.148.0 (25 Nov 2026) pins Electron 43.8.10 and Node 24.22.1 (from its package.json `nativeBuild.target`, cgmanifest.json and .nvmrc at the 1.148.0 tag), so it should work there too; not yet run on 1.148 itself. It fails on old editors: Sanay's VS Code 1.94.0 (Electron 30.5.1, Node 20.16.0) has no `node:sqlite`. Options: (a) `node:sqlite` on the editor's Node, with a minimum editor version; (b) `node:sqlite` on a bundled Node 24 (works on any editor version, larger download); (c) a WASM SQLite build (a new dependency). Recommendation pending M2 task 1's runtime decision.
- **VS Code:** in /Applications now (no longer translocated), but still 1.94.0 (Electron 30, Node 20.16). Needs 1.148 or newer (Node 24.22.1).
- Weekly hours (to turn the 20 to 25 week plan into dates).
- ~~Monthly model spending cap~~: answered 2026-11-27 (relay ceiling $50/month; development uses free tiers that don't train on inputs).

## Task 3 decisions (2026-11-19, my calls; Sanay can override)

- macOS only for Milestone 1 (the plan's "the OS you use daily"). macOS-specific code kept in small functions. Superseded 2026-11-27: the engine must become cross-platform (Milestone 2 task 10); see "Platform audit".
- Apps never run inside an export. Each run gets an APFS clone copy under `~/.riron/runs/<runId>`, deleted afterwards. Clone copies are instant and use almost no disk (disk is 98% full, about 9 GB free).
- No dependency installs yet: the user's `node_modules` is cloned into the run copy, read-only from the project. Running installs means running agent-written install scripts, which is a security decision for a later task. A lockfile or package.json dependency change gives a `deps-mismatch` warning.
- Environment built from an allowlist (PATH plus fixed values, a run-local HOME and TMPDIR, fakes from `.env.example`), never by stripping `process.env`. `.env` is never read.
- Memory limit enforced by polling process-tree RSS with `ps` (macOS has no cgroups), plus `--max-old-space-size`. Defaults: 2 GB, 60 s start, 10 min max run.
- Every run prints "not sandboxed; only run projects you trust" (security model: no sandbox claims until the OS layer exists).
