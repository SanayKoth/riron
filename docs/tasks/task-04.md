# Task 4: probe format v0, generated probes and differential runner

Read `CLAUDE.md` first. Its rules are hard requirements. Work in `packages/engine` only. Relevant plan sections (read only these): "The catching method" (Principles, Evidence ladder) and "The catching pipeline" (stages 6 and 7, "Side effects").

## Objective

Given a project, a reference version and a new version, Riron finds the app's routes, pages and CLI commands without AI, turns them into probes (JSON data), runs every probe against the reference twice and the new version once (each in a fresh run copy from Task 3), learns what is noise from the two reference runs, and reports what differs in the new version, and how. This proves Spike D: differential HTTP probing with noise cancelled.

Out of scope: AI-written probes (Task 8), browser probes (Task 9), the gate and reference policy (Task 10), fast checks (Task 7), storing results in SQLite. Probes in this task come only from the generator or from a JSON file passed by hand.

## Decisions already made (do not change)

- **Probes are data.** The harness runs them. A probe can never name an arbitrary program or URL: HTTP probes only take a path on the run's own `http://127.0.0.1:<port>`, and CLI probes only name a `bin` declared in the project's `package.json`.
- **No AI and no network** in this task. Discovery is static text scanning of the project's files (regular expressions, no new parser dependency), documented as a heuristic.
- **Fresh copy per run.** Each of the three runs (reference A, reference B, new) gets its own `startApp` call, so seed data starts fresh each time.
- **Runs are sequential by default** (`concurrency: 1`): start a copy, run all probes, stop it, then the next. The development Mac has 8 GB and is under memory pressure. Allow `concurrency` up to 3 as an option, but default to 1.
- **Exports, not tree IDs, are what get run.** The reference export is made right after its tree is resolved (CLAUDE.md: a tree ID alone is never stored).
- **Only two things are suspected findings:** a probe with verdict `new-failure`, and a report status of `new-version-fails-to-start`. A `changed` result is report data only. A different but healthy response may be an intended change, and only AI judging (Task 8) and the gate (Task 10) can tell. So `changed` never counts as a finding and never makes the exit code non-zero. Findings carry the evidence level "differential probe" (plan: Evidence ladder) and are labelled suspected, never confirmed.
- **Dependency changes make the run unverifiable, never a failure.** Installs aren't run yet (Task 3). If the dependencies differ, one of the versions runs with the wrong `node_modules`, so any failure would be Riron's fault, not the code's.
- **A failed or unverifiable start is a result, not an error.** If the new version fails to start while the reference starts, that is a top finding ("the app no longer starts"). If the reference can't start or gives `could-not-verify`, the whole comparison is "could not verify" with the reason.
- The probe code lives in `src/probe/` inside the engine for now. It moves to `packages/probe-dsl` later, so keep it free of engine-specific imports except the run harness.

## Pieces

### 1. Probe format v0: `src/probe/format.ts`

```ts
type HttpProbe = {
  id: string;                       // stable: derived from kind + method + path + a body hash
  kind: 'http';
  source: 'generated:route' | 'generated:page' | 'generated:notfound' | 'file';
  request: {
    method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    path: string;                   // starts with "/", no scheme, host or "//"; query allowed
                                    // generated probes may contain ":name" param segments, filled at run time (see 4)
    headers?: Record<string, string>;
    body?: { json: unknown } | { text: string };
  };
  timeoutMs?: number;               // default 10000
};
type CliProbe = {
  id: string;
  kind: 'cli';
  source: 'generated:bin' | 'file';
  command: { bin: string; args: string[]; stdin?: string };  // bin must be a package.json "bin" name
  timeoutMs?: number;               // default 10000
};
type Probe = HttpProbe | CliProbe;
```

- `HttpProbe` also has an optional `params?: string[]`, listing the `:name` segments in `path`. Only generated probes may have params; a probe from a file must have a concrete path.
- `validateProbe(unknown)` and `validateProbeFile(unknown)` (an array of probes): strict, unknown fields rejected, clear messages. Reject absolute URLs, paths not starting with `/`, `//`, header names `host`, `content-length`, `transfer-encoding` and `connection`, bodies on GET or HEAD, more than 256 KB of body, non-string args, and empty ids or duplicate ids.
- A CLI probe's `bin` is resolved against the run copy's `package.json` `bin` field. An unknown bin is a validation error at run time, never a fallback to PATH.

### 2. Discovery: `src/probe/discover.ts`

`discoverTargets(projectDir)` returns `{ routes: Route[]; pages: Page[]; bins: Bin[]; warnings: string[] }`. It reads files only, skipping `node_modules`, `.git`, build output (`dist`, `build`, `.next`, `out`, `coverage`) and files over 512 KB.

- **Express-style routes** in `.js`, `.cjs`, `.mjs`, `.ts`, `.tsx` and `.jsx` files: `<ident>.<method>(<string literal path>` for methods `get`, `post`, `put`, `patch`, `delete` and `all`, where the path is a single- or double-quoted or backtick literal with no `${`. This covers `app.get('/x'`, `router.post("/y"`, `fastify.get('/z'` and `server.route`-less styles. Record the file and line. Path params (`:id`) are kept as written. Mounted routers (`app.use('/api', router)`) are not resolved in v0; add a warning when `.use('/<prefix>'` with a router is seen.
- **Next.js:** `app/**/page.{js,jsx,ts,tsx}` gives pages; `app/**/route.{js,ts}` gives API routes, with methods from `export (async )?function (GET|POST|PUT|PATCH|DELETE)` or `export const (GET|POST|...)`. Also `pages/**/*.{js,jsx,ts,tsx}` gives pages (excluding `_app`, `_document`, `_error` and `pages/api`), and `pages/api/**` gives API routes with method `GET`. Also look under `src/app` and `src/pages`. Route groups `(group)` are removed from the path, and `[id]`, `[...slug]` and `[[...slug]]` become params.
- **CLI bins:** `package.json` `bin` (string or object).
- De-duplicate identical method plus path.

### 3. Generation: `src/probe/generate.ts`

`generateProbes(targets, { maxProbes = 60 })` returns probes, deterministic and in a stable order:
- Each GET route and each page: `GET <path>`, keeping its params as `:name` segments with `params` set. Next.js `[id]`, `[...slug]` and `[[...slug]]` become `:id`, `:slug` and `:slug`. The runner fills them (section 4).
- Each POST, PUT and PATCH route: one request with JSON body `{}` (the "empty and missing" edge case). DELETE routes: `DELETE <path>`, params filled the same way.
- One not-found probe: `GET /riron-probe-not-found`.
- Each bin: `--help` and `--version`. A bin that isn't JavaScript still gets these probes; they report `unsupported-bin` at run time.
- Order: all GET and HEAD first, then CLI, then writing methods (POST, PUT, PATCH, DELETE) last, so mutations can't change earlier reads. If over `maxProbes`, keep GETs first and say how many were dropped in a warning.

### 4. Running probes: `src/probe/run.ts`

`runProbes(handle, probes, appRoot)` runs probes one at a time against a ready `AppHandle` and returns one `Observation` per probe:
- HTTP: `fetch` to `handle.result.url + path` with the probe's timeout (AbortSignal), `redirect: 'manual'`. Capture `status`, a header subset (`content-type`, `location`, plus every header name, for noise learning), the body (first 256 KB as text; also parsed JSON when the content type is JSON and it parses), `durationMs`, and `error` (`timeout` or `connection` with the message). Also capture the app log lines written during this probe (from `handle.getLog()` length before and after), the last 50 lines max. After each probe, note whether the app has ended (crashed).
- CLI: resolve the bin to a file in the run copy. If it starts with a `#!/usr/bin/env node` shebang or ends in `.js`, `.cjs` or `.mjs`, run `[process.execPath, file, ...args]`. Otherwise the observation is `unsupported-bin` with a reason (see "Platform-neutral code"). No shell. Use the same allowlist env as the app (export `buildRunEnv` usage or a small helper), cwd the run copy, and stdin from the probe. Capture `exitCode`, `signal`, stdout and stderr (256 KB cap each), `durationMs` and timeout. Kill the CLI's process tree on timeout (reuse `killTree`).
- If the app ended during a probe, the rest of the probes for that run get `error: 'app-ended'`.
- **Filling params (`bindParams`), reference run A only.** Before a probe with params runs in reference A, fill each `:name` from ids seen in earlier GET responses of the same run:
  - Prefer the most recent earlier GET whose path is a prefix of this one (for example `GET /todos` for `/todos/:id`), then any earlier GET.
  - In its JSON body, take the first value, in document order, of a key equal to the param name, or `<name>` without an `Id`/`_id` suffix, or `id` or `_id` inside an object. Use strings and integers only, URL-encoded.
  - If nothing fits, fall back to `1`.
  - Record each binding (`{ probeId, param, value, from: <probeId> | 'fallback' }`).
  - Reference B and the new run use exactly the same concrete paths as reference A, so all three runs send identical requests.

### 5. Noise and comparison: `src/probe/compare.ts`

- `normalize(observation, run)`: first replace this run's own values with placeholders, everywhere they appear: HTTP body text and JSON string values, the `location` header, CLI stdout and stderr, and captured log lines.
  - The run directory, the app root (`<runDir>/app`), and their `realpath` forms (for example `/var/...` and `/private/var/...` on macOS) become `<rundir>`. Replace the longest match first.
  - The run's origin, as `http://127.0.0.1:<port>`, `http://localhost:<port>`, `http://[::1]:<port>` and the same without the scheme, becomes `<origin>`. Never replace a bare port number.

  Otherwise the two reference runs differ only by folder and port, the output gets marked noisy, and real changes are hidden.
- Then replace volatile tokens in text and in JSON string values before comparing: ISO 8601 timestamps, RFC 1123 dates, UUIDs, 24-plus character hex or base64url runs that contain at least one digit and at least one letter (so a long plain word or identifier is never replaced), and 13-digit epoch-millisecond numbers. These are replaced with placeholders like `<timestamp>`.
- `learnNoise(refA, refB)` per probe:
  - status differs, so the status is noisy;
  - for JSON bodies, every JSON path whose normalized value differs between A and B is noisy. Array order: if two arrays have the same multiset of items but a different order, mark that array path as `unordered`;
  - for text bodies, if normalized text differs, the whole body is noisy (status and headers are still compared);
  - headers: compare only `content-type` (without parameters) and `location`. Header name sets are recorded but never compared in v0.
- `compareRun(refA, refB, next)` gives, per probe, one of:
  - `same`;
  - `changed` (with the list of differing fields or JSON paths, each with the reference and new value, truncated to 200 characters);
  - `new-failure` (new has a 5xx, timeout, connection error or app-ended where the reference didn't, or a CLI exit code that became non-zero, or a signal);
  - `fixed-or-changed-failure` (the reference failed and new doesn't);
  - `existing-failure` (both fail the same way);
  - `noisy` (the reference runs disagree on everything compared, for example the status), so it can't be judged;
  - `only-in-new` (the probe targets a route discovered only in the new version);
  - `only-in-reference`.
- Durations are never compared, except for timeouts.

### 6. Orchestration: `src/probe/differential.ts`

`runDifferential({ home, projectRoot, referenceExportDir, newExportDir, recipe, probes?, concurrency = 1 })`:
1. Discover targets in both exports, union them (tagging each with where it was found), and generate probes, unless `probes` is given.
2. Dependencies, checked before any app starts: if `compareDependencies(referenceExportDir, newExportDir)` (Task 3's lockfile and `dependencies`/`devDependencies` check) finds differences, or the new export differs from the project (whose `node_modules` gets cloned), the report status is `could-not-verify` with reason `dependencies changed; installs are not run yet`, plus the differing files. Never `new-failure`.
3. For each of reference A, reference B and new: `startApp`. If ready, `runProbes`, then `stop()`. Record the start result and timings for each.
4. Start outcomes: if the reference can't start (any non-ready status), the report status is `could-not-verify` with the reason. If the new version can't start but the reference can, the report status is `new-version-fails-to-start`, with its status, reason and log tail.
5. Otherwise compare and build the report.

Report (JSON, written to `<home>/inspections/<project>/<YYYYMMDDTHHMMSSZ>-<8 random hex>/report.json`, for example `20261129T173000Z-1a2b3c4d`, with no colons, because they're illegal in Windows file names; plus `probes.json` and each run's observations):

```
{ status: 'compared' | 'could-not-verify' | 'new-version-fails-to-start', reason?,
  reference: { rev, treeId, exportDir }, next: { treeId, exportDir },
  findings: [...],        // suspected only: new-failure results, or the fails-to-start entry
  results: [{ probeId, probe, verdict, details }],
  bindings: [...],        // param values used (section 4)
  coverage: { probes, byVerdict: { same: n, changed: n, ... }, referenceNotFound: n },
                          // referenceNotFound: probes that got 404 in reference A, not counting
                          // the deliberate not-found probe (low-value probes)
  timing: { runs: [{ name: 'reference-a' | 'reference-b' | 'new', startMs, probeMs, stopMs, totalMs }],
            totalMs },   // totalMs covers export, discovery, all runs and comparison
  noiseSummary, warnings }
```

`<project>` uses the same folder-name helper as `watch`.

**Retention:** after writing a report, keep the newest 20 inspection folders for that project and delete older ones. Sort by folder name, since the timestamp prefix sorts by time. Only folders directly inside `<home>/inspections/<project>/` whose names match the inspection-name pattern are touched. Anything else is left alone, and nothing outside that folder is ever deleted. Deletion errors become warnings, never failures.

**Choosing the reference is behind one function, `resolveReference({ projectRoot, home, rev })`**, which returns `{ rev, treeId, exportDir }`. Nothing else in the code decides what the reference is. Task 10's reference policy (starting point, clean and held references) replaces this function's body without touching the callers. In this task it just calls `exportReference`.

`exportReference(projectRoot, rev = 'HEAD', home)`: resolve `<rev>^{tree}` through `runGit`, build a `Snapshot`-shaped object, and export it immediately with `exportSnapshot` to `<home>/snapshots/<project>/<treeId>` (skip if it already exists). Never touch the user's index or refs.

### 7. CLI: `src/cli/diff.ts`

Script `"diff": "tsx src/cli/diff.ts"`.

```
diff <projectRoot> [--reference <rev>] [--recipe <file>] [--probes <file>] [--concurrency N] [--json]
```

- Reference defaults to `HEAD` (the last commit). New is the current working tree (capture plus export, as `run` does).
- Prints, in order:
  1. The sandbox note and the number of discovered routes, pages and bins.
  2. The probe count.
  3. Each run's start line, with its start, probe and total time.
  4. Coverage: probes per verdict, plus the reference-404 count.
  5. **Suspected findings**: each `new-failure` (or fails-to-start) with its probe (method plus path, or bin plus args) and evidence.
  6. **Changes (not findings until AI judging and the gate)**: each `changed` result with its first few differences.
  7. The total duration, then the report path.
- `--json` prints the report JSON only.
- Exit codes:
  - 0: compared, with no suspected findings. `changed` results alone still exit 0.
  - 1: at least one suspected finding.
  - 2: `could-not-verify`, or bad usage.

## Platform-neutral code (new rule, 2026-11-27)

Riron will ship as a VS Code extension on Mac, Windows and Linux, so all new engine code must be platform-neutral. Milestone 1 still runs and is tested on macOS only, and Task 3's macOS-only harness parts (`ps`, `lsof`, `cp -c`, process groups) are reused as they are; they get fixed in a later cross-platform pass.

- Build route paths from path segments joined with `/`, never from `path.relative(...)` strings. On Windows those use `\`. Test this by feeding discovery a relative path that uses `\` through a small pure function.
- Normalize file paths in reports to `/`.
- CLI probes: run JavaScript bins with `[process.execPath, file, ...args]`. A bin that isn't JavaScript gets an `unsupported-bin` result with a reason in v0, rather than spawning it directly. This avoids `.cmd` shims and executable-bit differences.
- Text comparison treats `\r\n` and `\n` as equal.
- No new calls to Unix-only programs or APIs. If something truly can't be neutral, isolate it in one small named function and list it under "platform notes" in your report.
- Reports are JSON files in the Riron home. No SQLite yet; storage is chosen later.

## Constraints

- No new dependencies. If you think one is needed (for example a parser), stop and say why.
- Child processes only via `execFile` or `spawn` with argv arrays, no shell. Git only through `src/git/run.ts`.
- Writes only to the Riron home (`snapshots/`, `runs/`, `inspections/`) and temp dirs. Never into the project. Tests use temp homes.
- Do not change Task 1 to 3 behaviour (Task 3b's port check included) except to export small helpers.
- Timing-sensitive and process-spawning tests go in `test:timing`.
- Do not commit.

## Required tests (Vitest, `packages/engine/test/probe/`)

Unit (main group):
- `validateProbe`: accepts good HTTP and CLI probes; rejects each bad case above.
- Discovery on fixture trees written by the test:
  - Express-style `app.get('/a')`, `router.post("/b")`, a template literal with no `${` is found, a template literal with `${` isn't. A commented-out route is found in v0 (a known limitation); test and document that;
  - Next app router with a `(group)`, `[id]` and `[...slug]`, a `route.ts` with `GET` and `POST` exports, the pages router with `pages/api`;
  - `bin` as a string and as an object;
  - `node_modules` and `.next` are skipped.
- Generation: params kept as `:name` segments with `params` set (Express `:id` and Next.js `[id]`, `[...slug]`), order (GETs, CLI, then writes), the not-found probe, the `maxProbes` cut with a warning, and stable ids across two calls.
- Noise: timestamps and UUIDs normalized; a JSON field that differs between reference runs is noisy and ignored; a reordered array with the same items is `unordered` and not a difference; a text body that differs between reference runs falls back to status-only.
- Compare verdicts: each verdict above, from hand-built observations.
- Run-specific values: two reference observations that differ only by run dir and port are `same`, not noisy. This covers a CLI that prints its own path (`console.log(__filename)`), and an endpoint that returns an absolute URL in its body and in a `Location` header (`http://127.0.0.1:<port>/next`). A real change elsewhere in the same body is still reported as `changed`.
- Params: `bindParams` picks `id` from an earlier `GET /todos` body for `/todos/:id`, prefers the prefix match over another earlier GET, handles `todoId`/`todo_id` naming, falls back to `1` with `from: 'fallback'`, and the bound paths are identical across the three runs.
- Volatile tokens: `a1b2c3d4e5f6a7b8c9d0e1f2a3b4` and a base64url token with digits are replaced; a 32-letter word (`internationalizationlocalization`) and a long camelCase identifier with no digits (`thisIsAVeryLongIdentifierName`) are not.
- Inspection folder names: the generated name matches `^\d{8}T\d{6}Z-[0-9a-f]{8}$` and contains no `:`.
- Retention: with 22 fake inspection folders (names spread over different times), plus one unrelated folder and one file in the same project folder, writing a report leaves the newest 20 inspection folders (including the new one). The oldest ones are deleted, the unrelated folder and file are untouched, and another project's folder is untouched.
- Findings: a report with only `changed` results has no findings, and the CLI exits 0 (test the exit-code function directly).

Integration (timing group): a real temp git repo with a dependency-free app (`server.js` using a tiny local `app.get(path, handler)` router defined in the fixture, so discovery finds the routes, and a `bin` CLI script). Committed version: `GET /todos` returns JSON with a `generatedAt` timestamp, a random `requestId` and a fixed list; `GET /health` returns 200; `GET /users` returns a list of users with ids like `u-7` (not `1`), and `GET /users/:id` returns that user or 404; `GET /redirect` answers 302 with an absolute `Location: http://127.0.0.1:<port>/todos`; the CLI prints a fixed `--version` and, for `where`, its own file path. Working-tree change: `/todos` drops one item (a planted regression), `/health` returns 500, and the CLI `--version` changes. Run `runDifferential` with the reference as `HEAD` and the new version as the working tree. Assert:
- `generatedAt` and `requestId` are learned as noise and do not appear as differences;
- `/todos` is `changed` with the array difference;
- `/health` is `new-failure`;
- `/users/:id` is `same` (bound to `u-7`, so it's a 200, not a 404);
- `GET /redirect` and the CLI `where` probe are `same` (run dir and origin normalized);
- the not-found probe is `same`;
- the CLI `--version` probe is `changed`;
- every app process is dead afterwards, no run dirs are left, the report file exists under the temp home, and `expectRepoUntouched` holds.

In the same integration:
- `coverage` counts match the verdicts.
- `timing` has all three runs with non-zero `startMs`, `probeMs` and `totalMs`, and a `totalMs` at least their sum.
- A changed-but-healthy response alone (a second fixture where only the CLI `--version` changes) gives zero findings and exit code 0.

Also:
- The new version crashes on start (planted `throw` at top level), giving `new-version-fails-to-start`, which is a finding (exit 1).
- The reference hard-codes a port, giving `could-not-verify` with the Task 3b reason (exit 2).
- The working tree changes `package.json` `dependencies` (or the lockfile) against HEAD, giving `could-not-verify` with reason `dependencies changed; installs are not run yet`, no findings, and no app started.

## Acceptance criteria

- `pnpm typecheck` and `pnpm test` pass on Node 24, twice in a row, with all existing tests passing.
- Every required test exists and asserts real behaviour.
- Grep-clean: no `shell: true`, `exec(`, `execSync` or `spawnSync`; git only in `src/git/run.ts`.

## Report back

Files added and changed with one line each, test counts before and after, exact commands and results, deviations and why, anything untested or uncertain, any dependency you wanted, and platform notes (anything not platform-neutral).
