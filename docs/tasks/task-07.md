# Task 7: Fast checks and reference cache

Read `CLAUDE.md` first. Its rules are hard requirements, especially: never write anything inside the user's `.git` (timestamps included), and all git through `runGit`. Work in `packages/engine` (and `evals/` for §6). No new dependencies of Riron. Plan background: "Catching pipeline" stages 1–2 and "Speed and cost" in `docs/riron-plan.md` (lines 256–292).

**Status: decisions settled by the developer on 2026-12-04 (see "Decisions").**

## Goal

Before any probe runs, run the project's own deterministic checks (build, typecheck, lint and tests) on the new version, and compare each result with the trusted reference's result. A check that passes on the reference and fails on the new version is a suspected finding. A result already known for the reference tree is read from a cache instead of re-run. Plan: "Fast-check failures, such as a broken build or a newly failing test, skip the probe stages and go straight to the gate." The gate is Task 10, so in this task such a finding is reported and the probe stage is skipped.

KPI to watch: fast-check latency, the median seconds from settle to fast-check result on a small project. Beta target 90 s or less, launch target 60 s or less.

## 1. Which checks (Node stack, v0)

Checks come from the project's `package.json` scripts, detected by name, in this order:

| Check id | Script names tried (first match wins) |
|---|---|
| `build` | `build` |
| `typecheck` | `typecheck`, `type-check`, `tsc`, `check-types` |
| `lint` | `lint` |
| `test` | `test` (skipped if it is npm's default `echo "Error: no test specified" && exit 1`) |

If a project has no matching script, that check is `absent`: not run and not an error. Each check runs as `<packageManager> run <script>` through `execFile` with an argument array. The package manager comes from the lockfile, as `suggestNodeRecipe` does. The script itself is the project's own code and runs through the package manager's shell, the same trust model as the app's start command (Task 3: "not sandboxed; only run projects you trust"). **Each version runs its own script text.** A changed script is reported (§3c), never replaced.

**The test runner** is detected as Vitest or Jest from `devDependencies` and the `test` script. When one is detected, tests run through the project's own binary in `node_modules/.bin` with a JSON reporter, so results are known per test (§3 and §4). Otherwise the whole `test` script runs and is compared by exit status only.

**Changed files without crossing object stores.** Since Task 6c, the reference tree lives in the user's repository and the new tree in Riron's per-project store, so `git diff <refTree> <newTree>` can't work without putting both in one object database.
- **Do not solve this with alternates** (that's what freshened `.git` timestamps in 6b), and never copy objects into or near the repository.
- Instead run `git ls-tree -r -z --full-tree <tree>` on each tree against its own object database:
  - the reference: a plain read of the user's repository, no `GIT_OBJECT_DIRECTORY`;
  - the new tree: `GIT_OBJECT_DIRECTORY` set to Riron's store, no alternates.
- Compare path, mode and blob id in code to get added, modified and deleted paths.
- Both calls go through `runGit`.

**Not in this task:** security scanners (Task 7b, run only when already installed), dependency installs (see the backlog item in pm-status), other stacks.

## 2. Where checks run

- **One run copy per version, not one per check.** It uses the same mechanism as Task 3: an APFS clone of the export plus a clone of the project's `node_modules` under `<home>/runs/<runId>`.
  - The reference and the new version each get their own copy.
  - Within a version's copy, the checks run in a **fixed order: build → typecheck → lint → test**, so tests that need build output or generated code work as they do for the developer. A check that is `absent` is skipped; a failing check doesn't stop the later ones.
  - The reference's cached results must come from the same order in one copy. The cache entry records the order it was produced under, and an entry produced under a different order is a miss.
  - The flake guard's re-run happens in the new version's same copy, after the full sequence.
  - Build outputs, caches and `tsbuildinfo` are written into the run copy only, never into the project.
  - Exports are used under their leases (Task 6d), and the lease heartbeat covers long checks.
- **New one-shot mode in the run harness:** `runCommand(options)` reuses the workspace, environment allowlist, memory limit and process-tree kill from `src/run/`. It runs a command to its exit (no port, no readiness). It returns:
  - exit code, signal and duration;
  - **why it ended**: `exited`, `riron-timeout`, `riron-memory-limit`, or `killed-externally` (a signal Riron didn't send);
  - the peak resident memory of the process tree (from the existing `ps` polling);
  - the last 200 lines of output.

  Defaults: `build`, `typecheck` and `lint` 5 minutes each; `test` 10 minutes. The defaults can be overridden through the recipe file (new optional `checks` object, validated strictly, **with an upper bound of 30 minutes each**). `startTimeoutMs` and `maxRunMs` stay unbounded, as today.
- **Environment:** the run harness allowlist plus `CI=1`, `NO_COLOR=1`, `FORCE_COLOR=0`. `.env` is never read (as today).
- **Dependencies:** if the lockfile or `package.json` dependencies differ between the reference and the new version, fast checks report `could-not-verify: dependencies changed`, as `diff` does today. (A high-priority backlog item covers the case where the agent already installed them; not in this task.)
- The checks run one after another per version. The two versions run in parallel only if `--concurrency` is above 1 (default 1, because of memory on the development Mac).

## 3. Comparing results

Each check result is normalized:
- ANSI codes stripped;
- run-copy paths replaced by `<rundir>`;
- timings and durations replaced by `<duration>`;
- the volatile-token rules from `compare.ts` applied.

Then it is compared per item:

| Check | Item compared | New failure means |
|---|---|---|
| `build`, `lint` (exit status only) | the check | the reference exits 0 and the new version doesn't |
| `typecheck`, or `build` running `tsc` (TypeScript output detected) | each `file(line,col): error TSxxxx` diagnostic, keyed by file, code and normalized message (not line, which shifts), **counted as a multiset** | a key whose count in the new version exceeds its count in the reference (a second identical error is still new) |
| `test` with a JSON reporter | each test by full name | a test that passed in the reference and fails in the new version, or a test new to the new version that fails (§3b) |
| `test` without one | the check | the reference exits 0 and the new version doesn't |

**Merging.** If `build` and `typecheck` both report the same new TypeScript diagnostics, produce **one** finding, listing both checks.

**Verdicts per check:** `same-pass`, `same-fail` (an existing failure, never a finding), `new-failure`, `fixed`, `absent`, `flaky`, `could-not-verify`.

### 3a. Kills, timeouts and the flake guard

**On the reference:** a timeout, a memory-limit kill, an external kill or a crash gives `could-not-verify` for that check.

**On the new version:**
- **`killed-externally`**: a signal or kill Riron didn't cause, for example macOS killing a native binary under memory pressure. Gives `could-not-verify`.
- **`riron-timeout`**: counts as a `new-failure` (a hang) only if the reference's run of that check completed in under half the timeout. Otherwise it's `could-not-verify`.
- **`riron-memory-limit`**: a `new-failure` only if the reference's peak memory for that check stayed under half the limit. Otherwise `could-not-verify`.

This is the Task 6d load finding applied to checks. The reference's duration and peak memory are stored with its cached result, for exactly this rule.

**Flake guard.** A `new-failure` from `test` re-runs just the failing tests once on the new version, in the same run copy. If they then pass, the verdict is `flaky` with no finding, and both runs are recorded. `typecheck`, `build` and `lint` aren't re-run.

### 3b. New tests

- A test new to the new version (absent from the reference's results) that fails is a `new-failure`: an agent's own new test failing is real evidence.
- **Exception:** if its failure is only a missing snapshot, report `new test needs a snapshot: <name>` and make no finding. With `CI=1`, Jest and Vitest don't write new snapshots, so a new `toMatchSnapshot` fails only because the file doesn't exist. Detect it from the reporter's failure message (Vitest and Jest each have a stable message for an obsolete or missing snapshot in CI mode; use fixture outputs).

### 3c. Test-weakening signals (recorded and printed, never a finding in v0)

These feed Task 8's judge later. Each is part of the check result and printed by the CLI:
- **Script changed:** the `test` script text (or any check's script text) differs between reference and new: `test script changed: "<old>" → "<new>"`. The new version still runs its own script.
- **Removed tests:** tests present and passing in the reference but absent in the new version: `removed tests: N` (names in the result). In related mode, a reference test counts as removed **only** if:
  - its file was run in the new version (selected by related mode) and the test is absent from that run; or
  - its file was deleted by the change.

  A test file that related selection simply didn't pick contributes nothing. (Corrected 2026-12-04: "files that still exist" would have counted every unselected test file.)
- **Newly skipped:** tests passing in the reference and skipped or `todo` in the new version: `newly skipped: N`.

**Findings:** new kind `check-regression`, `label: 'suspected'`. Evidence holds the check id(s), the new items (diagnostics or test names, at most 20) and the first error line (Task 4b's helper).

## 4. Reference cache

**With a JSON test reporter (Vitest or Jest):**
- The reference's **full** test suite runs once per reference tree, and the per-test results are cached.
- On each turn, the new version runs only the tests related to the changed files (Vitest `vitest related <files> --run`, Jest `--findRelatedTests <files>`), and they're compared by test name against the cached reference results.
- A related test missing from the reference cache is "new" (§3b).
- Since the reference is HEAD until Task 10, one full reference run serves every turn until the next commit.

**Without one,** and for `build`, `typecheck` and `lint`: run the whole script on both sides, and cache the reference result by tree.

**Key:** reference tree id, check id, and a fingerprint of everything that can change the result:
- the exact argv and the script text;
- the package manager and its version;
- the Node version **found on the run's stripped `PATH`** (`node --version` through `execFile` with that environment), not `process.version`;
- a hash of the lockfile and `package.json`;
- a `CHECKS_VERSION` constant, bumped whenever Riron's normalization changes.

The related-files list is **not** part of the key; it's what made the cache almost never hit.

- **Stored** at `<home>/checks/<projectFolder>/<treeId>/<checkId>-<fingerprint8>.json`, written atomically. The stored result is the normalized one, plus the duration and peak memory (§3a).
- **A hit** skips running that check on the reference. An entry is used only if its fingerprint matches exactly.
- **Retention:** keep the cache folders of the newest 20 reference trees per project, by last use, and always the current reference. Use the same lease and purge protocol as exports (6d); reuse the helpers.
- **Never cache** a `could-not-verify` reference result.
- **New-version results** (whole-script checks, and full-suite results if a full run happened) are cached too, so the next turn's reference may already be known.
- **The eval summary** reports the cache-hit rate (reference check results served from the cache, over all reference check results needed).

## 5. Where it fits

- **New CLI** `pnpm run check <projectRoot> [--reference <rev>] [--json]`: snapshot, reference, fast checks, report. Exit 0 with no findings, 1 with a suspected finding, 2 for could-not-verify. This is the same contract as `diff`.
- **`diff` runs fast checks first.** If any `check-regression` finding results, the probe stage is skipped (`probes: skipped (fast-check failure)`) and the report says so. Otherwise probes run as today. `--no-checks` skips fast checks.
- **The report** gains a `checks` section: per check, verdicts, cache hits, timings, peak memory and the §3c signals. The CLI prints one line per check, for example `typecheck: new-failure (2 new errors)` or `test: same-pass (cached reference, 14 related tests)`, then the §3c lines when present.
- **Triage (narrow, deterministic).** Skip fast checks and probes with the status `skipped: documentation-only change` **only** when every changed file is added or modified (**never deleted**) and matches one of: `*.md` (not `.mdx`), `LICENSE*`, `CHANGELOG*`, `docs/**/*.md`. Everything else, including `.mdx`, `.svg`, `.txt` and images (code can import or read them), runs. When unsure, run the checks.
- **`watch`** doesn't run checks yet. It still snapshots and exports, so the inspection pipeline that triggers on settle is a later task.

## 6. Evaluation corpus v1

The v0 apps have no build, typecheck, lint or tests, so fast checks have nothing to compare. Extend the corpus (version `v1`):

1. Add a `node:test` suite to each existing app (no new dependencies): about 8 tests each, covering the routes and the store, run by `"test": "node --test"`. Exit-status comparison only. The base apps must pass their own tests.
2. Add a third app, **`ts-utils`**: a small TypeScript library and CLI.
   - Scripts: `"build": "tsc"`, `"typecheck": "tsc --noEmit"`, `"test": "vitest run"`, `"start": "node dist/server.js"`, which serves a few JSON routes so the probe stage still has something to probe.
   - **`typescript` pinned to a 5.x version** (plain JavaScript, so native-binary kills on the development Mac don't make the eval noisy; the self-check on `~/projects/riron` covers the native TypeScript 7). `vitest` is pinned too. Both are corpus-app dependencies in its own lockfile, as Express and Fastify were.
   - It exercises per-diagnostic typecheck comparison, per-test comparison and the reference cache.
3. **New cases**, ground truth as in v0, with `"kind": "any"` where the probe can't see it:
   - **7 bugs:**
     - a type error from a renamed property;
     - a logic bug caught by an existing test in the related file;
     - a logic bug covered only by a test in an **unrelated file of the same app**, which related-test selection misses (a deliberate case that shows the limit of related mode; ground truth stays a bug, so the expected outcome is a miss by fast checks, written to match);
     - a build-breaking import;
     - an agent "fix" that weakens a test so it passes while the bug stays (ground truth: a bug, missed by fast checks; the report must show `removed tests` or `newly skipped`, or the changed assertion);
     - the agent changes the test script to skip the failing test (ground truth: a bug, missed by fast checks; the report must show `test script changed`);
     - a lint-only issue with no lint script, so `absent` must not be a finding.
   - **7 clean changes:**
     - a refactor that keeps all tests green;
     - a behaviour change with its test updated in the same change;
     - a new test;
     - a typed refactor that shifts line numbers of an existing, unrelated type error (`same-fail` by key, not a finding);
     - a docs-only change (triage skip);
     - an existing failing test left failing (`same-fail`);
     - **a flaky test**: fails the first time it runs in a copy and passes on re-run (a marker file in the run copy). Expected: `flaky`, no finding.
   - Cases may declare expected §3c signals (`expect.signals`: for example `["test-script-changed"]`), and the scorer checks them in addition to findings.
4. Expectations for v0 cases don't change. Recall on v0 bugs may rise, because tests now cover some behaviour. That's a real improvement and is reported, not tuned.
5. The eval runs with fast checks on. Its summary adds per-check timings, the fast-check latency (median and max) and the reference cache-hit rate.
6. **Before setting the v1 baseline:** run corpus v0 with `--no-checks` and confirm it matches the current baseline per case. That proves the probe stage didn't change. Then, after Task 7 is committed, a clean corpus v1 run becomes the new single baseline, and the history table records v0's last numbers and v1's first.

## 7. Tests (Vitest; throwaway repos and fixture projects; temp `RIRON_HOME`)

1. **Script detection:** every name variant; npm's default `test` skipped; `absent` checks; package-manager selection; runner detection.
2. **`runCommand`:**
   - exit codes, signals and timeouts with the tree killed (no process left);
   - each end reason (`exited`, `riron-timeout`, `riron-memory-limit`, `killed-externally`, the last by sending a signal from outside);
   - peak memory reported;
   - environment allowlist (no inherited secret);
   - output tail;
   - writes only in the run copy: the project's full listing is identical, `node_modules` included.
3. **Changed files:** `ls-tree` on each side gives added, modified and deleted paths matching a known change; the reference read uses no `GIT_OBJECT_DIRECTORY` and the new read uses only Riron's store (assert the git env per call); the 6c listing test confirms the git common dir is identical, timestamps included, after `check`.
4. **Normalization and comparison:**
   - TypeScript diagnostics keyed without line numbers (a shifted line is `same-fail`);
   - the multiset rule (a duplicate identical error is new);
   - build and typecheck merged into one finding;
   - JSON reporter parsing for Vitest and Jest (fixture outputs);
   - every verdict;
   - the flake guard;
   - §3a rules: an external kill gives `could-not-verify`; a timeout is `new-failure` only when the reference ran in under half the timeout, else `could-not-verify`; a memory kill likewise against the reference's peak;
   - §3b: a new failing test is a finding; a missing snapshot is a message, not a finding;
   - §3c: script changed, removed tests (including the related-mode rule) and newly skipped are all reported, never findings;
   - **removed tests in related mode:** a turn that changes one source file in a project with 10 test files reports `removed tests: 0`. A test deleted from a selected file is reported; a deleted test file's tests are reported.
   - **one copy per version:** build, typecheck, lint and test run in that order in one run copy per version. A test that reads build output passes when the build ran first. The reference cache comes from the same order.
5. **Cache:**
   - the full reference suite is run once, then served from the cache for the next turns with different changed files (assert the hit);
   - miss by fingerprint (Node version on the stripped `PATH`, lockfile, script text, argv);
   - atomic writes;
   - retention to 20 plus the current reference, under leases;
   - `could-not-verify` never cached;
   - new-version results reused when that tree becomes the reference;
   - the hit rate is computed.
6. **Pipeline:**
   - `check` CLI exit codes;
   - `diff` skips probes after a `check-regression`;
   - `--no-checks`;
   - triage: a docs-only add or modify skips; a deletion of a `.md` file runs; `.mdx`, `.svg` and `.txt` run;
   - dependency change gives `could-not-verify`;
   - the git common dir is identical after a full `check` and `diff` (6c listing, timestamps included).
7. **Recipe bounds:** a `checks` timeout over 30 minutes is rejected; `startTimeoutMs` and `maxRunMs` keep accepting any positive value.
8. **Eval:** corpus v1 validation (case counts per app, patches apply, expectations and `signals` valid); the scorer accepts `check-regression` and checks expected signals; the summary includes the cache-hit rate.
9. All 550 existing tests pass. Expectations change only where the report shape gained `checks`; list each one.

## Manual checks (the PM runs these)

1. **`~/riron-playground-express`** (add a `node:test` file and a `test` script in a **throwaway copy**, never the playground itself):
   - a clean change gives `same-pass`, with the cache hit on the second run;
   - a planted logic bug that a test covers gives `test: new-failure` and probes skipped;
   - `.git` listing identical.
2. **`~/projects/riron` itself (read-only, temp home):**
   - `check` against HEAD with a harmless uncommitted change. Typecheck and tests run in a run copy, and the timings and peak memory are reported. This is the real-world latency number.
   - The repo's `.git` and working tree are identical afterwards. Use the full listing; for the working tree, path, size, sha256 and mtime outside `node_modules`.
   - **If Riron's own suite is killed by the 2 GB process-tree memory limit,** record it as a finding about the default limit (with the peak memory), not a Task 7 failure.
3. **Eval:**
   - corpus v0 with `--no-checks`, matching the current baseline per case;
   - corpus v1, run twice, results stable;
   - fast-check latency and cache-hit rate reported.

## Out of scope

Security scanners (7b), dependency installs and the installed-node_modules shortcut (backlog), the gate (Task 10), AI judging of check differences and of the §3c signals (Task 8), Python and other stacks, `watch`-triggered inspections, warm server processes, Windows.

## Decisions (settled by the developer, 2026-12-04)

1. **Scanners (OSV-Scanner, Semgrep, Gitleaks):** out of Task 7. Task 7b runs each only when it is already installed on `PATH`, and reports `absent` otherwise.
2. **Dependency installs:** none. A dependency change stays `could-not-verify`. High-priority backlog item, revisited right after Task 7: when the lockfile changed but the project's `node_modules` already matches the new lockfile (the agent ran the install itself; check `node_modules/.package-lock.json` for npm, `node_modules/.modules.yaml` for pnpm, and the equivalents for others), run the new version's checks with it and use the reference's cached results. No install is run.
3. **Corpus v1:** approved, with the changes in §6 (the related-mode limit case reworded, a script-skip bug, a flaky clean case, TypeScript 5.x in `ts-utils`, and a v0 `--no-checks` run before the new baseline).
4. **Triage:** approved, narrowed as in §5 (only added or modified `*.md`, `LICENSE*`, `CHANGELOG*`, `docs/**/*.md`; never deletions; when unsure, run).
5. **Flake guard:** approved, plus the kill and timeout rules in §3a.
6. **Bounds:** a 30-minute maximum for each `checks` timeout; `startTimeoutMs` and `maxRunMs` stay unbounded.

## Revision 1 (2026-12-04, decisions by the developer after the PM's verification)

1. **Scorer: explicit check expectations; remove the blanket rule.**
   - Remove the rule that counts any `check-regression` on a bug case without check expectations as valid and caught.
   - Add explicit entries `{"kind": "check-regression", "check": "test"}` to the **v0 bug cases a test should catch**, judged against the restored strict tests from item 4, not against today's results.
   - For `ts-utils` (Vitest, per-test results), also name the expected failing test: `{"kind": "check-regression", "check": "test", "test": "<full test name>"}`. The scorer matches on the check id and, when given, the test name.
   - An unlisted check failure on a bug case stays **invalid**, and any check failure on a clean case is a false positive.
   - Update `evals/README.md` and the scorer tests.
2. **Reference retry (accepted).** A failing reference check runs once more in the same copy before it is trusted and cached. **Both runs are recorded in the cache entry.**
3. **Re-verification of cached reference failures (new).**
   - When a test that is cached as **failing** in the reference comes out **passing** (`fixed`) in the new version, re-run that one test on the reference before reporting.
   - If it now passes on the reference, update the cache entry (it was a false failure) and recompute the verdict for that test against the updated reference.
   - For status-mode checks (no per-test results), the same rule applies to the whole check: a cached failing reference with a passing new version re-runs the reference once.
   - **Why:** a cached false failure is exactly what hid regressions in 15 notes-app cases in the first v1 run, and in real use it would hide them until the next commit.
   - **Test:** a reference test cached as failing, which passes when re-run, is re-verified when the new version shows it fixed. The cache entry is updated, the verdict is recomputed, and a later real regression in that test is caught.
4. **Strict corpus tests (option B), with one rule.**
   - Restore strict tests in both v0 apps' `node:test` suites. They must be the tests a careful developer would write **from each app's own behaviour** (its routes, README and response shapes), **not derived from the planted-bug list**.
   - Each test gets a one-line comment justifying it by the behaviour it checks (for example `// GET /stats reports total, done and open counts of the seeded todos`), never by a bug id.
   - Update the three clean-case patches (`todo-api/clean-remove-stats`, `todo-api/clean-stricter-validation`, `notes-app/clean-pagination-envelope`) so each also updates its tests in the same change, as a careful agent would. Their ground truth stays clean.
   - Then re-run v0 with `--no-checks` (it must still match the baseline per case) and v1. **Explain every per-case change** from the current v1 run (`20261205T024852Z-bb2f961e`).
5. **Recall by stage in the eval summary.** Report bugs caught by probes only, by checks only, by both, and by neither (counts and case ids). "Caught by probes" means a valid probe or start finding; "caught by checks" means a valid `check-regression`.
6. **Full-suite fallback (accepted as implemented):** deleted non-test source file, config change, or more than 200 changed files.

Tests for Revision 1: the scorer (explicit entry matched; unlisted check finding invalid; test-name matching for `ts-utils`); the reference retry recording both runs; re-verification (above); corpus validation (every check entry names a known check; `ts-utils` entries name a test that exists in the base or new version); the recall-by-stage summary. All 688 existing tests pass, apart from expectations that asserted the blanket rule; list each one.

## Revision 2 (2026-12-05, decisions by the developer)

### A. Hang investigation and fixes (engine; applies whatever the suites)
1. **Find out what happened to the 876 s run** (`notes-app/bug-version-wrong-path` in `~/.riron/evals/20261206T003753Z-aee7b719`; the new version's `test` took 876 s against a 10-minute default timeout). Either Riron's timeout fired plus an unbounded or long flake re-run, or the timeout didn't fire. Reproduce with a check that hangs, report each attempt's `endReason` and duration, and fix the cause.
2. **`runCommand` hygiene:** stdin is `'ignore'`; stdout and stderr are drained continuously (a full pipe blocks the child), and only the last 200 lines are kept; **the flake re-run is bounded by the same timeout as the first run**, and the check's reported duration says how much came from each attempt.
3. **Adaptive timeout on the new version.**
   - When a cached reference result exists for the check, the new version's timeout is **`max(30 s, 5 × reference duration)`, capped by the configured timeout**. Without a cached reference, the configured timeout applies (defaults: build, typecheck, lint 5 minutes; test 10 minutes).
   - The §3a hang rule still applies, judged against this timeout: a timeout counts as a hang (`new-failure`) only if the reference finished in under half of it, otherwise `could-not-verify`.
   - The report and the CLI print the timeout used for each check (for example `test: new-failure (hang: killed at 30 s; reference 0.5 s)`).
   - **Tests:** a hanging check with a cached 0.5 s reference is killed at about 30 s and reported as a hang; without a cached reference, the configured default applies; the flake re-run of a hanging check is bounded by the same adaptive timeout.

### B. Blind rewrite of the v0 apps' test suites (corpus)
1. The current strict suites are kept as a recorded data point only (PM review: "bug-aware suites: 20/20 v0 check catches"); they are replaced.
2. **Blind writer (a separate, fresh subagent; the PM runs it).** It gets only copies of each v0 app (source, `package.json`, `data/`, `lib/`, `bin/`, `node_modules`; no `test/`, no git history, no README exists) in a temp folder outside the repo. It has no access to the repo, `evals/cases/`, eval results or the current tests. It writes `node:test` suites from app behaviour, with one behaviour-based justification comment per test, and these hang fixes:
   - a per-test timeout via `--test-timeout` in the test script;
   - bounded readiness waits;
   - an awaited `server.stop()` that closes all connections;
   - ephemeral ports;
   - timeouts on child processes.
3. **Integration (the PM, not blind):** copy the new suites into `evals/apps/`; update the three clean-case patches (`todo-api/clean-remove-stats`, `todo-api/clean-stricter-validation`, `notes-app/clean-pagination-envelope`) so they apply to the new tests and change them in the same patch; confirm the 20 `check-regression` entries still make sense (each is a real bug, so a test failure caused by it is a valid catch); confirm the base apps pass their new suites.

### C. Evaluation
- Re-run v1 twice, one at a time, outputs to files. Wall-clock should be about 4 minutes. Explain every per-case change against `20261206T003753Z-aee7b719`, separating changes from the new suites from changes from the engine fixes.
- Record in the v1 baseline that check recall comes from suites written blind to the planted bugs, and keep the bug-aware result (20/20 v0 check catches) as the comparison point.

**Order:** both subagent runs (A and the blind writer) start at the beginning of a fresh usage window; full outputs go to files; only summaries and changed cases are read.

## Revision 3 (2026-12-06, decisions by the developer)

Do not run the eval corpus (`pnpm run eval`); the PM runs it on the final code. Write full test output to files and read only summaries and failing tests.

### A. The seven other affected clean cases (corpus)
Seven clean patches change behaviour that the new blind suites test, so the suites go red on intended changes. As in the three cases already updated, **each patch also updates its tests, as a careful agent would**; ground truth stays clean (no expectation, tag or case changes). Failing tests per case on the patch as it is today:
- todo-api: `clean-priority-field` (12), `clean-slug-field` (12), `clean-stats-timestamp` (3), `clean-logger-format` (2), `clean-health-request-id` (1)
- notes-app: `clean-served-at` (2), `clean-help-text` (1)

Rules:
- Change only the assertions the intended change makes wrong: update them to the new behaviour, and add a test of the new behaviour where natural, with the usual one-line behaviour comment. Never delete or weaken a test just to make it pass, and keep the hang protections.
- For each case: apply the patch to a temp copy of the app, run `npm test` (output to a file), and confirm it passes. Also confirm the corpus validation test passes (every patch applies).
- Report per case: which tests changed and why.

### B. Sleep: re-run checks that slept (engine)
1. **New version.** When a check's verdict on the new version is `new-failure` or `flaky`, and any attempt that contributed to it has `suspendedMs > 0`, re-run the check once in the same new-version copy, with the same scope (related tests or full suite) and the same adaptive timeout.
   - If the re-run saw no sleep, its verdict replaces the first one. The normal rules, including the flake guard, apply to the re-run.
   - If the re-run slept too, the check is `could-not-verify`, with the reason "the machine slept during both runs".
   - At most one sleep re-run per check per inspection. Passing verdicts, and failures that match the reference, are kept whether or not the machine slept.
2. **Reference side.** A reference attempt with `suspendedMs > 0` that failed or timed out is **never cached** and never used as evidence. It is re-run under the existing reference retry.
   - If the retry passes, or fails without sleep, the normal retry rules apply.
   - If both attempts slept and neither passed, the check is `could-not-verify` ("the machine slept during both reference runs") and nothing is cached.
   - A passing attempt is trusted even if the machine slept.
   - The same rule covers re-verification of a cached reference failure (Revision 1, item 3): a re-verification run that slept and failed changes nothing in the cache, and that test is `could-not-verify`.
3. The report and the CLI say when a sleep re-run happened, for example `test: passed (re-run: the machine slept 412 s during the first run)`. Every attempt keeps its `suspendedMs`.
4. **Tests** (use the injectable clock in `runCommand`, or a fake check runner, and no real sleeping):
   - a new-version failure that slept and then passes on the re-run is reported as passed;
   - a failure that slept and fails again without sleep is a `new-failure`;
   - two sleeping runs give `could-not-verify`;
   - a passing check that slept is not re-run;
   - a slept failing reference is not cached, and the retry decides;
   - two slept failing reference attempts give `could-not-verify` with nothing cached;
   - a slept failing re-verification leaves the cache unchanged.

### C. Awake time in the probe stage (engine)
These timers are plain `setTimeout` today and fire on wake as if the whole sleep had been spent running:
- `src/run/harness.ts`: `maxRunTimer` (`recipe.maxRunMs`) and `startTimer` (`recipe.startTimeoutMs`);
- `src/probe/run.ts`: the HTTP probe's `AbortSignal.timeout(timeoutMs)`, and the bin probe's kill timer.

Steps:
1. Move the awake-time ticker out of `src/run/command.ts` into a small shared helper, for example `src/run/awake-timer.ts`, exporting `awakeTimer(limitMs, onExpire, { now?, tickMs?, suspendGapMs? })` that returns `{ cancel(), elapsedMs(), suspendedMs() }`. `runCommand` uses it and its behaviour and tests stay the same.
2. Use the helper for the four timers above. For HTTP probes, an `AbortController` aborted by the helper replaces `AbortSignal.timeout`.
3. Record `suspendedMs` on the probe observation and on the start result when it is above 0, with a warning in the report. There are no new verdict rules for probes in this revision; only the measurement changes.
4. Look at `HTTP_REQUEST_TIMEOUT_MS` (readiness polling, `req.setTimeout`) and say whether sleep affects it. Change it only if the fix is one line.
5. **Size limit:** if this grows beyond the helper, these four call sites and their tests, stop after step 1, report what's left, and leave it for the next task.
6. **Tests:** the helper (fires after the awake limit; a jump in the clock longer than the gap is not counted); a start timeout and a probe timeout that do not fire early across a simulated sleep (injected clock).

### D. Recall reported two ways (eval summary)
- The summary prints planted-bug recall twice:
  - **with checks**, the headline v1 figure, as today;
  - **probe-only**: bugs with a valid probe or start finding (caught by probes only, plus caught by both), out of the same denominator, labelled "what a project with no tests gets".
- `--json` carries both figures.
- `evals/README.md` explains both figures and names probe-only as the figure Task 8 must raise.
- Scorer tests cover both figures.

### Verification the subagent runs
- Typecheck and the full test suite twice, with output to files.
- `git diff --stat` on files outside this revision's scope.
- The size-limit decision in C, stated.
- Do not commit.
