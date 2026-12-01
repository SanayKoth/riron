# Task 5: Evaluation corpus v0

Read `CLAUDE.md` first. Its rules are hard requirements. Engine code goes in `packages/engine`; corpus data goes in a new top-level `evals/` folder. Plan sections, only if you need background: "KPIs → Engine quality" and "Evaluation harness" in `docs/riron-plan.md`. If this spec and the plan disagree, follow this spec (the known differences are listed at the end).

## Goal

A fixed corpus of small apps and changes, a runner that puts each change through `diffProject`, and a scorer that turns the results into the engine-quality KPIs. The corpus must measure **false positives as well as catches**. To do that it holds clean, intended changes next to planted bugs. Every case records the ground truth: should it produce a finding, and on which probe?

The corpus records **ground truth, not what today's engine can do**. Some planted bugs below cannot be caught by the v0 generated probes. That is deliberate: they keep recall honest and will measure later work (model-written probes, Task 8). Never change a case's expectation, or drop a case, to make the engine look better. If you think an expectation is wrong, stop and report it.

## 1. Layout

```
evals/
  README.md                 What the corpus is, how to run it, how to add a case
  corpus.json               Corpus version and the app list (below)
  apps/
    todo-api/               App A, the base version (committed source, package-lock.json; node_modules ignored)
    notes-app/              App B, the base version
  cases/
    todo-api/<case-id>/case.json
    todo-api/<case-id>/change.patch      (absent for the baseline case)
    notes-app/...
```

`corpus.json`:
```json
{ "version": "v0", "apps": [ { "name": "todo-api", "dir": "apps/todo-api", "recipe": { ... } } ] }
```
`recipe` uses the existing Task 3 recipe format and is validated with the existing validator. Add `evals/apps/*/node_modules/` to `.gitignore`.

## 2. The two apps

Both are small, working, realistic apps. Each has seed data with stable ids and reads `$PORT`.

**App A, `todo-api`:** Express 4, CommonJS JavaScript.
- Routes: `GET /health`, `GET /todos`, `GET /todos/:id`, `POST /todos` (requires a non-empty `title`; responds 400 otherwise), `PATCH /todos/:id`, `DELETE /todos/:id`, `GET /stats` (counts of total, done and open).
- In-memory store in `lib/store.js`, loaded from `data/seed.json` (ids `t-41`, `t-42`, ... ; at least 4 todos, some done). `lib/config.js` reads the port. A request-logger middleware and an error-handling middleware.

**App B, `notes-app`:** Fastify 5, ESM JavaScript (`"type": "module"`), plus a `bin` CLI.
- Routes: `GET /health`, `GET /notes`, `GET /notes/:slug`, `POST /notes`, `GET /search` (the `q` query parameter is optional; without it the route returns `[]`), `GET /tags`.
- Seed notes in `data/notes.json` with stable slugs, at least one note with an empty `tags` array, and an object-valued `meta` field.
- `package.json` `bin`: `notes` → `bin/notes.js` with `--help`, `--version` (read from package.json), `list` and `show <slug>`. `lib/text.js` holds shared helpers (for example `slugify`) used by both the server and the CLI.

**Dependencies.** These are dependencies of the corpus apps, not of Riron: exact versions pinned in each app's committed `package-lock.json`, with no other runtime dependencies. Riron's own `package.json` and lockfile must not change.

**Before writing any case**, run `pnpm run diff` on each base app twice, with no change (the baseline cases do this too). Both runs must give zero findings and zero `changed`. If they don't, fix the app, not the engine.

## 3. Case format

`case.json`:
```json
{
  "id": "todo-api/bug-get-by-id-crash",
  "app": "todo-api",
  "type": "bug",
  "description": "GET /todos/:id reads todo.name.trim() after a field rename; todos have no name, so it throws (500).",
  "expect": {
    "outcome": "finding",
    "findings": [ { "kind": "new-failure", "probe": { "kind": "http", "method": "GET", "path": "/todos/:id" } } ],
    "alsoValid": []
  },
  "tags": { "severity": "high", "category": "crash", "layer": "route", "probeType": "generated-http" }
}
```

Rules:
- `type`: `bug` or `clean`. `id` is `<app>/<folder name>` and unique. Folder names start with `bug-` or `clean-`; the empty change is `clean-baseline`.
- `expect.outcome`: `finding` for every bug, `no-finding` for every clean case.
- `expect.findings` (bugs only, at least one): each entry has a `kind`: `new-failure`, `new-version-fails-to-start`, or `any`.
  - A `new-failure` or `any` entry also has a `probe`: either `{ "kind": "http", "method", "path" }` or `{ "kind": "cli", "bin", "args" }`.
  - `"kind": "any"` means a finding of **any kind** on that probe counts, including kinds that don't exist yet (Task 8 adds new ones). The corpus never needs editing when kinds are added.
  - A `new-version-fails-to-start` entry has no probe.
  - An entry may carry an optional `note` (free text, ignored by the scorer) saying which request would reveal the bug, for example `"unknown id, e.g. GET /todos/t-999"`.
  - The entries are alternatives: a bug is **caught** when at least one of them appears in the report.
- `expect.alsoValid` (bugs only): extra findings that are also correct, in the same shape, for side effects. It may be the string `"any"`. Use `"any"` whenever the bug can break probes other than the expected one: a process crash, a hang that blocks the server, or a failure at startup. A finding not listed in `findings` or `alsoValid` is a false positive, even on a bug case.
- **Which `kind` to use.** Every `wrong-result`, `input-handling` and `data-integrity` bug uses `"kind": "any"`, because v0 has no finding kind for a wrong 200 response. Crashes, hangs and startup failures use the specific kind.
- **Probe paths.** The `path` is a route template such as `/todos/:id` or a concrete path such as `/todos/t-999`. For a `needs-custom-probe` bug, the entries name the request that would actually reveal the bug, which may not be a request the v0 generator makes.
- `tags` (bugs only, all four required). Allowed values:
  - `severity`: `high` (crash, hang, fails to start, data loss), `medium` (wrong result on a main path, accepts invalid input), `low` (minor or edge-case wrong result)
  - `category`: `crash`, `hang`, `startup`, `wrong-result`, `input-handling`, `data-integrity`
  - `layer`: `route`, `middleware`, `data`, `startup`, `cli`
  - `probeType`: the probe that would reveal the bug: `generated-http`, `generated-cli`, `startup`, `needs-custom-probe` (needs a request or command the v0 generator doesn't make)
- `change.patch`: a `git diff` of the base app (paths relative to the app folder), applied as an **uncommitted** change. Make each patch by editing a scratch copy and running `git diff`; never write hunks by hand. A patch must not touch files outside the app, `package-lock.json`, or the `dependencies` and `devDependencies` fields. Clean case `clean-version-bump` is the one exception: it edits only the `version` field.
- Bugs must look like plausible coding-agent mistakes (renames, missed awaits, off-by-ones, wrong paths), not obvious sabotage. Clean changes must be correct, deliberate changes.

## 4. The cases (write exactly these: 10 bugs, 10 clean changes and a baseline per app)

You may adjust the code details so the effect is what's described. Do not change the effect, the expectation or the tags. If a bug doesn't behave as described when run by hand (for example it doesn't actually crash), report it instead of rewriting it.

### todo-api bugs

| Folder | Change | Expected findings | Tags (severity, category, layer, probeType) |
|---|---|---|---|
| bug-get-by-id-crash | `GET /todos/:id` uses `todo.name.trim()` after a "rename" | new-failure GET /todos/:id | high, crash, route, generated-http |
| bug-stats-missing-field | `/stats` counts `t.tags.includes('urgent')`; todos have no `tags` | new-failure GET /stats | medium, crash, route, generated-http |
| bug-logger-drops-next | Logger middleware refactor forgets `next()`; every request hangs | new-failure GET /todos, **or** new-version-fails-to-start (with HTTP readiness the app never becomes ready); alsoValid `"any"` | high, hang, middleware, generated-http |
| bug-config-missing-module | `server.js` requires `./lib/settings` (the file is still `lib/config.js`) | new-version-fails-to-start | high, startup, startup, startup |
| bug-post-unhandled-rejection | `POST /todos` made async; a validation error is thrown inside it with no catch, which crashes the process (Express 4) | new-failure POST /todos; alsoValid `"any"` (every probe after the crash fails, and probe order may change) | high, crash, route, generated-http |
| bug-list-off-by-one | `GET /todos` returns `todos.slice(0, -1)` (pagination off-by-one), status 200 | any GET /todos | medium, wrong-result, route, generated-http |
| bug-stats-done-count | `/stats` counts `done` with `<=` on an index; done count is one too high, status 200 | any GET /stats | low, wrong-result, data, generated-http |
| bug-post-no-validation | Title check removed; `POST /todos` with `{}` creates an untitled todo (201 instead of 400) | any POST /todos | medium, input-handling, route, generated-http |
| bug-unknown-id-crash | `GET /todos/:id` with an unknown id throws (reads a property of `undefined`) instead of 404; known ids still work | new-failure GET /todos/t-999 (an unknown id) | high, crash, route, needs-custom-probe |
| bug-delete-wrong-items | `store.remove` uses `splice(index)` with no count, deleting every todo after it; still responds 204 | any GET /todos (after a delete, the list has lost the later items), **or** any DELETE /todos/:id | high, data-integrity, data, needs-custom-probe |

### todo-api clean changes

| Folder | Change |
|---|---|
| clean-baseline | No change (no patch file) |
| clean-stats-timestamp | `/stats` adds `generatedAt: new Date().toISOString()` |
| clean-health-request-id | `/health` adds `requestId: crypto.randomUUID()` |
| clean-new-route | Adds `GET /todos/:id/history` (returns `[]` for known ids) |
| clean-remove-stats | `/stats` deliberately removed, with a comment saying it is deprecated (404 in the new version) |
| clean-router-refactor | Todo handlers moved to `routes/todos.js`, mounted with `app.use('/todos', router)`; behaviour identical |
| clean-priority-field | Every todo gains `priority: 'normal'` in responses |
| clean-stricter-validation | `POST /todos` without a title now responds 422 with a clearer message (was 400) |
| clean-logger-format | Logger prints a different, longer line per request |
| clean-simulated-latency | `GET /todos` waits 200 ms before responding (simulated database latency) |
| clean-slug-field | Every todo gains a readable `slug` such as `buy-milk-2026-11-30-weekly` |

### notes-app bugs

| Folder | Change | Expected findings | Tags |
|---|---|---|---|
| bug-slug-json-parse | `GET /notes/:slug` calls `JSON.parse(note.meta)`; `meta` is already an object, so it throws | new-failure GET /notes/:slug | high, crash, route, generated-http |
| bug-response-schema-drops-tags | A Fastify response schema is added for `GET /notes` that omits `tags`; Fastify silently drops the field, status 200 | any GET /notes | medium, wrong-result, route, generated-http |
| bug-register-after-listen | A plugin is registered after `listen()`; startup throws | new-version-fails-to-start; alsoValid `"any"` (the throw can come after the port is open, so probes may see the process end) | high, startup, startup, startup |
| bug-missing-named-export | Server and CLI import `slugify` under a new name that `lib/text.js` doesn't export; ESM load fails | new-version-fails-to-start; alsoValid `"any"` | high, startup, startup, startup |
| bug-version-wrong-path | `notes --version` reads `../../package.json` (wrong relative path) and exits 1 | new-failure cli `notes --version` | low, crash, cli, generated-cli |
| bug-cli-list-empty-tags | `notes list` crashes on a note with empty `tags` (`tags[0].toUpperCase()`) | new-failure cli `notes list` (args exactly `["list"]`) | medium, crash, cli, needs-custom-probe |
| bug-tags-infinite-loop | `GET /tags` loop with a wrong increment never ends when a note has no tags. The loop is synchronous, so it blocks the whole server | new-failure GET /tags; alsoValid `"any"` (every later HTTP probe times out) | high, hang, data, generated-http |
| bug-search-missing-q | `GET /search` calls `q.toLowerCase()` with no guard; without `q` it throws | new-failure GET /search | medium, crash, route, generated-http |
| bug-post-overwrites-slug | `POST /notes` with an existing slug silently overwrites that note (was 409) | any POST /notes (note: body with an existing slug; 201 instead of 409), **or** any GET /notes/:slug (the note's content changed) | medium, data-integrity, data, needs-custom-probe |
| bug-list-order-reversed | `GET /notes` sort comparator flipped; newest-first becomes oldest-first, status 200 | any GET /notes | low, wrong-result, route, generated-http |

### notes-app clean changes

| Folder | Change |
|---|---|
| clean-baseline | No change (no patch file) |
| clean-served-at | `GET /notes/:slug` adds `servedAt: new Date().toISOString()` |
| clean-new-route | Adds `GET /notes/:slug/raw` (the body as text) |
| clean-help-text | `notes --help` text rewritten and extended |
| clean-version-bump | `package.json` `version` 1.0.0 → 1.1.0 (only that field) |
| clean-plugin-refactor | Note routes moved into a Fastify plugin `routes/notes.js` registered with `prefix: '/notes'`; behaviour identical |
| clean-pagination-envelope | `GET /notes` returns `{ items, total }` instead of a bare array (intended API change) |
| clean-fastify-logger | `Fastify({ logger: true })`: JSON log lines with time, pid and request ids |
| clean-cli-export | Adds a `notes export` subcommand |
| clean-comments-only | JSDoc comments and local variable renames only |
| clean-cache-header | `GET /notes` adds a `cache-control: max-age=60` header |

## 5. Runner (`packages/engine/src/eval/`)

`runCorpus(options)`: for each selected case, and each repeat:
1. Copy the base app into a new temp dir (outside any git repository). Add node_modules from the dependency cache (step 6) as an APFS clone (`/bin/cp -c -R`, as the run harness does). The app's `.gitignore` ignores `node_modules`.
2. `git init`, add and commit the base as the reference, all through `runGit` (`src/git/run.ts`). Set the identity with `-c user.name=... -c user.email=...` flags; never touch global or user git config.
3. Apply `change.patch` with `git apply` (through `runGit`), leaving it uncommitted.
4. Call `diffProject` with the app's recipe and a **fresh temp `home`** for this case (so snapshots and inspections never land in the real `~/.riron`). Generated probes only; no `--probes` file.
5. Record the raw result (below), then delete the temp copy and the temp home, also on errors and on Ctrl-C.
6. Dependencies: once per app per lockfile, `npm ci --ignore-scripts` (via `execFile` with an argument array, no shell) into `<RIRON_HOME>/evals/deps/<app>-<sha256 of the lockfile, first 12 hex>/`, reused while the lockfile is unchanged. If the cache is missing and npm fails (for example offline), stop with a clear message.

Raw result per case run: case id, repeat index, report `status` and `reason`, every finding (kind, probeId, probe as `describeProbe` prints it plus its fields), every probe's verdict, timing, and runner errors. An exception in one case is recorded as `error` for that run, and the corpus continues.

Output folder: `<RIRON_HOME>/evals/<YYYYMMDDTHHMMSSZ-8hex>/` containing `results.json` (raw, with the corpus version, the engine's git commit, the Node version and the start time) and `score.json`. The runner never writes into `evals/` or anywhere else in the repo.

## 6. Scorer (`score(results, corpus)`, pure, in `src/eval/score.ts`)

Definitions:
- **Completed inspection:** a case run whose report status is `compared` or `new-version-fails-to-start`. `could-not-verify` and `error` runs are not inspections; they are counted and listed separately.
- **Matching:** a finding matches an expected entry when:
  - **kind:** the kinds are equal, or the entry's kind is `any`. An `any` entry needs a probe, so it never matches a finding without one, such as `new-version-fails-to-start`. Finding kinds the scorer doesn't know are accepted and kept as they are, never rejected.
  - **probe, HTTP:** the methods are equal and the paths match.
    - **The probe side is the concrete path actually sent.** Build it from the probe's `request.path` with each `:param` replaced by its value from `report.bindings` (entries with the same `probeId`; when there are different values per run, use the new version's). The runner records this `sentPath` per probe in `results.json`.
    - Paths are compared without the query string, segment by segment, and must have the same number of segments.
    - **An entry segment `:name`** matches any value.
    - **A concrete entry segment** (for example `t-999` in `/todos/t-999`) matches only when the probe really sent that value. A generated probe bound to `t-41` does **not** match `/todos/t-999`. A probe segment still left as a template (no binding recorded) matches only a `:name` entry segment, never a concrete one.
    - Request bodies are not compared.
  - **probe, CLI:** the bins are equal and the args are exactly equal.
- **Valid finding:** on a bug case, a finding that matches `expect.findings` or `alsoValid`. Everything else is **invalid**: every finding on a clean case, and unlisted findings on a bug case.
- **Caught:** a bug case run with at least one finding matching `expect.findings`.

Per case run, an outcome:
- Bugs: `caught`; `change-only` (not caught, but an expected probe's verdict is `changed`, `only-in-new` or `only-in-reference`); `missed`; `could-not-verify`; `error`.
- Clean cases: `ok`; `false-positive`; `could-not-verify`; `error`.

Metrics, computed over all runs (each repeat counts):
| Metric | Formula | Plan KPI it maps to (beta / launch target) |
|---|---|---|
| Suspected precision | valid findings ÷ all findings; `n/a` when there are none (never 0 % or 100 %) | Suspected precision (≥ 50 % / ≥ 60 %) |
| Suspected false positives per 100 inspections | invalid findings ÷ completed inspections × 100 | False positives per 100 inspections (≤ 3 / ≤ 2; the plan's target is for confirmed findings, shown for reference) |
| Same, clean cases only | invalid findings on clean runs ÷ completed clean runs × 100 | (secondary) |
| Planted-bug recall | caught bug runs ÷ all bug runs (could-not-verify, error and missed all count as not caught) | Planted-bug recall (≥ 40 % / ≥ 55 %) |
| Recall by severity, category, layer and probeType | the same, per tag value, as caught/total and % | Planted-bug recall, per breakdown |
| Confirmed precision; confirmed false positives per 100 | printed as `n/a: no confirmed findings until the gate (Task 10)` | Confirmed precision; false positives per 100 inspections |

Also: counts of outcomes, the could-not-verify rate over all runs, and with `--repeat N` above 1, the list of **inconsistent** cases (outcomes that differ between repeats).

The printed summary shows each metric with its counts (for example `precision 7/9 = 77.8 %`) and the beta target. Both false-positive lines also print the number of **completed clean runs**, so one false positive is read in context, for example `false positives per 100 inspections: 1 / 42 = 2.4 (completed clean runs: 21)`. Next come the breakdown tables, then one line per case (id, outcome, findings), with false positives and missed bugs listed first. `score.json` holds the same data.

## 7. CLI (`src/cli/eval.ts`, scripts in `packages/engine/package.json`)

- `pnpm run eval [--app <name>] [--case <id>] [--repeat N] [--json]`: run, then score, write both files, print the summary and the output folder. Exit 0 when every case run finished (whatever the scores); exit 2 if any case run is `error`. Print the run harness's sandbox note once.
- `pnpm run eval:score <results.json> [--json]`: score saved results again without rerunning.

## Required tests (Vitest, `packages/engine/test/eval/`)

1. **Scorer, unit (synthetic results, exact numbers):** precision, both false-positive rates, recall overall and per tag. Edge cases:
   - no findings at all gives precision `n/a`;
   - a `could-not-verify` bug run counts as not caught and is excluded from the inspection count;
   - an unlisted finding on a bug case is invalid, and doesn't count as caught unless an expected one is also present;
   - `alsoValid: "any"` makes every finding on that case valid;
   - `change-only` versus `missed`;
   - CLI probe matching compares args exactly;
   - inconsistent repeats are listed.
   - `"kind": "any"`:
     - it matches a `new-failure` on that probe;
     - it matches a finding kind the scorer doesn't know (for example `"wrong-result"`), which counts as caught and valid;
     - it doesn't match the same kind on a different probe;
     - it never matches `new-version-fails-to-start`.
   - path matching (probe side uses the sent path built from `report.bindings`):
     - the entry `/todos/:id` matches a probe `/todos/:id` bound to `t-41`;
     - the entry `/todos/t-999` matches a probe that sent `/todos/t-999`;
     - the entry `/todos/t-999` does **not** match a probe `/todos/:id` bound to `t-41`;
     - the entry `/todos/t-999` does **not** match a probe left as `/todos/:id` with no binding recorded;
     - the query string is ignored;
     - a different segment count doesn't match.
   - `sentPath` is recorded per probe in `results.json`.
   - the printed summary includes the completed clean run count next to both false-positive lines.
   - the case validator rejects `"kind": "any"` without a probe.
2. **Corpus validation (on the real `evals/`):**
   - every `case.json` passes a strict validator (unknown fields rejected), and ids are unique and match folder names;
   - bug cases have all four tags with allowed values; clean cases have no tags and no findings;
   - each app has exactly 10 bugs, 10 clean changes and `clean-baseline`;
   - every patch applies cleanly to its base app (`git apply --check` in a temp copy, through `runGit`);
   - no patch touches the lockfile, files outside the app, or dependency fields (only `clean-version-bump` touches package.json);
   - `corpus.json` recipes validate.
3. **Runner integration (`test:timing`, no network):** a tiny zero-dependency fixture corpus under `test/fixtures/eval/` (one `node:http` app with an Express-style `app.get('/x', ...)` call that discovery finds, one bug that throws, one clean change that adds a timestamp field, one baseline). Expected outcomes: `caught`, `ok`, `ok`. Also check:
   - the real `~/.riron` is untouched (`RIRON_HOME` points at a temp dir);
   - the fixture's base app files are byte-identical afterwards;
   - no temp copies or temp homes are left;
   - `results.json` and `score.json` are written.
4. **CLI:** `eval:score` on a saved synthetic results file prints the expected numbers; bad arguments exit with usage.
5. All 290 existing tests still pass, unedited.

## Manual checks (the PM runs these)

- The full corpus, twice: same outcomes both times, and the time per case.
- Read every patch, and run each bug by hand on its app to confirm the described effect.
- Every false positive and every `change-only` explained by reading its report.
- Every `caught` outcome on a `needs-custom-probe` bug explained by reading its report. The probe must really have sent the request the entry's `note` describes (path, and the body where the note names one). Bodies aren't compared by the scorer, so this check guards against a catch for the wrong reason.
- Project-untouched check: `evals/` and the repo unchanged after a run (`git status`); nothing left in temp dirs.

## Out of scope

Verifying fixes (plan: "verification correctly fails on a wrong fix"), real-bug and recorded-session corpora, edge fixtures, the placebo check, nightly runs and release blocking, model cost logging, browser probes, and more apps. Engine changes of any kind: if the corpus exposes an engine bug, record it in your report; don't fix it.

## Report back

Files changed, test counts, the full `pnpm run eval` summary from one run, each app's base-run result, any case whose effect didn't match the description, and the time a full corpus run takes.

## Known differences from the plan

- The plan defines confirmed precision and false positives per 100 inspections on **confirmed** findings. There is no gate yet (Task 10), so v0 reports the suspected versions and prints the confirmed ones as `n/a`.
- The plan asks for "an equal number" of clean changes. This spec has 10 bugs and 10 clean changes per app, plus a baseline each.
