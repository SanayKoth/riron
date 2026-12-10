# Riron evaluation corpus (v1)

A fixed set of small apps and changes. Each change goes through `diffProject`, and a scorer turns the results into the engine-quality numbers (suspected precision, false positives per 100 inspections, planted-bug recall). The corpus holds clean, intended changes next to planted bugs, so it measures false positives as well as catches.

The corpus records **ground truth, not what today's engine can do**. Some planted bugs cannot be caught by the v0 generated probes. That is deliberate: it keeps recall honest and will measure later work. Never change a case's expectation or tags, or drop a case, to make the engine look better.

## Layout

```
corpus.json            corpus version, the app list and each app's recipe
apps/<app>/            the base app: source, package.json, package-lock.json (node_modules is ignored)
cases/<app>/<case>/    case.json and change.patch (no patch for clean-baseline)
```

Apps: `todo-api` (Express 4, CommonJS), `notes-app` (Fastify 5, ESM, with a CLI) and `ts-utils` (a small TypeScript library, CLI and JSON routes, with `typescript` 5.x and `vitest`). Their dependencies belong to the apps, not to Riron: exact versions pinned in each app's own `package-lock.json`.

`todo-api` and `notes-app` each have 10 bugs, 10 clean changes and `clean-baseline` (no change at all) (plus the three dependency-change cases of Task 7d, below), and since v1 a `node:test` suite (`"test": "node --test --test-timeout=10000"`, exit status compared; written blind to the planted bugs, 67 and 70 tests). `ts-utils` has 7 bugs, 7 clean changes and `clean-baseline`; it exercises the fast checks of Task 7. Its base app has one known type error and one known failing test (`src/legacy.ts`), on purpose: they must never be findings. It starts without a build (`node src/server.ts`, Node strips the types), so the probe stage can run on it.

Corpus v1 adds `expect.signals` (for example `["test-script-changed"]`): the test-weakening signals the report must carry, checked by the scorer in addition to the findings. A finding of kind `check-regression` is expected where the fast checks should catch a bug: `{"kind": "check-regression", "check": "test"}`, and for `ts-utils` (per-test results) also `"test": "<full test name>"`, which must be among the failing tests of the finding. There is no blanket rule: a check failure that a bug case does not list is an invalid finding, and any check failure on a clean case is a false positive. Every v0 bug case lists a `test` entry, judged against the app's own strict `node:test` suite (written from each app's routes, store and CLI behaviour, with a one-line comment per test naming the behaviour it checks). A clean case whose change alters a tested behaviour updates the tests in its patch, as a careful agent would: `todo-api/clean-remove-stats`, `clean-stricter-validation`, `clean-priority-field`, `clean-slug-field`, `clean-stats-timestamp`, `clean-logger-format`, `clean-health-request-id` and `notes-app/clean-pagination-envelope`, `clean-served-at`, `clean-help-text`. Their ground truth stays clean; a patch only changes the assertions the intended change makes wrong (and adds a test of the new behaviour), never deletes or weakens a test. The summary also reports recall by stage: bugs caught by probes only, by checks only, by both and by neither (a valid probe or start finding, and a valid `check-regression`). The summary prints planted-bug recall twice, over the same bugs: **with checks** (the headline v1 figure: the bug's expected finding is in the report) and **probe-only** (bugs with a valid probe or start finding: caught by probes only plus caught by both), labelled "what a project with no tests gets". `--json` carries both: `recall` and `recallProbeOnly`. Probe-only is the figure Task 8 must raise: the checks need the project's own tests, the probes do not. Because the probe stage is skipped after a check failure, the eval runs the probe stage alone once more on those cases (a shadow run, recorded in `results.json` as `probeShadow`, never scored as the run) to see whether probes would also have caught the bug. Some `ts-utils` bugs are ground truth bugs that the fast checks miss on purpose (a bug covered only by an unrelated test file, a skipped test, an excluded test, a lint-only issue with no lint script); their expectation stays the bug and the outcome is `missed`.

## Dependency-change cases (Task 7d)

When the lockfile and `package.json` change, Riron runs the new version's fast checks if the project's `node_modules` was installed from the new lockfile (the agent's own install), and compares them with the reference's **cached** results. The probe stage stays `could-not-verify` on such a turn (the reference app cannot start without its own dependencies), so the report's `status` is `could-not-verify` even when the fast checks ran: read `checks.status` and `checks.dependencies` in `results.json`. A case with `"dependencyChange"` in `case.json` is run like this:

1. Before the patch, the eval runs the fast checks once on the unchanged base app (`checksOnly`), which fills the reference cache, as an earlier turn would have.
2. It applies the patch (which changes `package.json` and `package-lock.json`).
3. `"dependencyChange": "installed"`: it simulates the agent's install with `npm ci --ignore-scripts` in a folder of the case's own temp directory (never in `evals/apps/`, never in the user's project), and moves the finished `node_modules` into the case copy. It is moved, not cloned: a clone gives every folder a new mtime, and npm's hidden lockfile would look older than the folders, which Riron's check treats as "changed after the install". The install needs the network (the packages are not in the base app's dependency cache); install scripts never run. `"not-installed"`: nothing is installed, `node_modules` stays the old tree.

**What these cases expect, and how it is scored.** The inspection as a whole stays `could-not-verify` on a dependency-change turn, because the probe stage cannot run: app behaviour was not checked. That is honest, so it is not turned into `ok`. A case states what it expects of the fast checks in `case.json`: `expect.outcome` may be `"could-not-verify"` (clean cases only, and then `expect.checks` is required), and `expect.checks` is `{"status": "ran" | "could-not-verify" | "skipped"}` (allowed on any case). The scorer compares each run with these statements, and prints and records every difference under `expectation mismatches` (in `score.json`: `expectationMismatches`): the inspection was not could-not-verify, the checks had another status than stated, or a case that expects `could-not-verify` had a finding. A run with the fast checks off (`--no-checks`) has no checks section and is only compared on the inspection status and the findings. The summary also prints, among the fast-check lines, `checks-only verifications (app behaviour not checked: dependencies changed; fast checks ran): N (<case ids>)`; `score.json` has the same figure as `checks.checksOnlyVerifications` (`{count, caseIds}`, one id per run). It counts runs whose inspection is `could-not-verify` while `checks.status` is `ran`. A bug whose fast checks caught it is not counted there: a check failure skips the probe stage, the inspection is `compared`, and the run is `caught`.

The three cases (all add `slugify` 1.6.6, exact, with the lockfile entry produced by `npm install --save-exact --ignore-scripts`):

- `todo-api/clean-add-dependency` (installed): adds a route `GET /todos/:id/slug` that uses it. Expectation: inspection `could-not-verify`, `checks.status` `ran` (test `same-pass` against the cached reference), no finding.
- `todo-api/bug-add-dependency-breaks-route` (installed): `GET /todos/:id` returns the title as a slug. Expectation: a `check-regression` on `test` (inspection `compared`, `checks.status` `ran`).
- `notes-app/clean-dependency-not-installed` (not installed): only the dependency is added. Expectation: inspection `could-not-verify`, `checks.status` `could-not-verify` (`node_modules` does not match the new lockfile), no finding.

## Running it

From `packages/engine`:

```
pnpm run eval [--app <name>] [--case <id>] [--repeat N] [--no-checks] [--json]
pnpm run eval:score <results.json> [--json]
```

`--no-checks` turns the fast checks off, which is exactly the v0 behaviour (only the probe stage). The summary of a run with checks on adds the fast-check latency (median and max, from the start of the inspection), the per-check timings and the reference cache-hit rate. All cases of one app share one temporary check-cache folder during a run (they have the same committed base, so the same reference tree), which stands for the same project across turns.

For each case run the runner copies the base app to a temp folder (outside any git repository), clones the cached `node_modules` into it, makes a git commit as the reference, applies `change.patch` as an uncommitted change, and calls `diffProject` with the app's recipe and a fresh temp Riron home. Temp copies and homes are deleted afterwards.

Results go to `<RIRON_HOME>/evals/<timestamp>-<hex>/` (`results.json` and `score.json`). The runner never writes inside the repository. Dependencies are installed once per app per lockfile with `npm ci --ignore-scripts` into `<RIRON_HOME>/evals/deps/`; the first run needs the network. Runs are not sandboxed: only run code you trust.

Exit code 0 when every case run finished (whatever the scores), 2 if any run is an `error` or the arguments are wrong. A full v0 corpus run took about 2.5 minutes; a v1 run with fast checks on takes about 5 to 9 minutes (hung apps make their own test suites wait for their request timeouts).

## A case

`case.json` holds the id (`<app>/<folder>`), `type` (`bug` or `clean`), a description, the expectation and, for bugs, four tags. See `docs/tasks/task-05.md` for the format and the matching rules. In short:

- `expect.findings` are alternatives; the bug is caught when at least one appears in the report. `"kind": "any"` accepts a finding of any kind on that probe.
- `expect.alsoValid` lists side-effect findings that are also correct (or `"any"`). Any other finding is a false positive, even on a bug case.
- A HTTP probe matches by method and path. An entry segment `:name` matches any value; a concrete entry segment matches only a probe that really sent that value.

## Adding a case

1. Copy the base app to a scratch folder, `git init` and commit it.
2. Make the change, then `git add -A && git diff --cached > change.patch` (never write hunks by hand). The patch must not touch `package-lock.json`, files outside the app, or the dependency fields (except a case with `"dependencyChange"`, see above).
3. Add `cases/<app>/<folder>/case.json`. Folder names start with `bug-` or `clean-`.
4. Run `pnpm test` (the corpus validation test checks the format, that every patch applies, and the counts per app) and `pnpm run eval --case <id>`.
