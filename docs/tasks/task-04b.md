# Task 4b: Task 4 follow-ups (token rule, error line in evidence, test files in discovery)

Read `CLAUDE.md` first. Its rules are hard requirements. Work in `packages/engine` only. This is a small follow-up to Task 4 (`docs/tasks/task-04.md`, committed as `3d057d8`). No plan reading is needed.

Change only what is listed here. Do not remove or rework anything else. `--concurrency` stays as it is (default 1). No new dependencies.

## 1. Volatile-token rule (`src/probe/compare.ts`)

Today `LONG_RUN` replaces any run of 24 or more `[A-Za-z0-9_-]` characters that contains at least one digit and one letter. That also hides readable slugs such as `my-first-blog-post-2024-final`, which can hide a real change.

**New rule (decided by the developer).** A long run (same `LONG_RUN` boundaries, 24+ characters) becomes `<token>` only if it is one of these:
- **pure hex:** only `[0-9a-fA-F]`, with at least one digit and at least one letter;
- **base64url:** only `[A-Za-z0-9_-]`, containing at least one uppercase letter, one lowercase letter and one digit.

Every other long run is left unchanged.

Why: masking too little is caught by the two reference runs (the field becomes noise, or the probe `noisy`). Masking too much silently hides real changes.

Known consequence (accept it, note it in a comment): an all-lowercase random id such as a cuid (`clh3am8xk0000qwer1234abcd`) is no longer masked. A value that differs between the reference runs is learned as noise.

Leave the timestamp, date, UUID and epoch-ms rules as they are.

## 2. First error line in finding evidence

Today a `new-failure` finding shows the last log lines written during the probe. For a thrown error those are deep stack frames, so the message (for example `Error: planted regression`) is not visible.

**Change.**
1. **Find the line.** Add a pure exported helper, `firstErrorLine(lines: string[]): string | undefined`, in `src/probe/run.ts` or a small new file in `src/probe/`. It returns:
   - the first line that looks like an error: after optional leading whitespace and an optional `Uncaught `, an identifier ending in `Error` or `Exception` (e.g. `Error`, `TypeError`, `RangeError`, `SyntaxError`, `MyAppError`, `ValidationException`), optionally followed by `[CODE]`, then `:`. Node's `Error [ERR_X]: msg` form counts too.
   - otherwise, the line just before the first stack-frame line (one matching `^\s+at `), if that line is not blank;
   - otherwise `undefined`.

   Cut the result to 500 characters.
2. **Record it on the observation.** In `runProbes`, compute it from **all** the log lines written during the probe, before they are cut to the last 50. Store it as an optional `firstErrorLine` on `Observation`, only when found.
3. **Normalize it.** `normalize()` treats it like the log lines: run folders become `<rundir>`, then volatile tokens are replaced.
4. **Put it in the evidence.** A `new-failure` result's `details` carry `firstErrorLine` (from the new run) next to `log`. The finding's `evidence` therefore includes it.
5. **The app fails to start.** For a `new-version-fails-to-start` finding, add `firstErrorLine` computed from `logTail` (split into lines), when found.
6. **CLI (`src/cli/diff.ts`).** For each finding, print `error: <line>` before the log lines, when present. Keep the existing log lines.

Comparison is unchanged: `firstErrorLine` is evidence only and never affects a verdict.

## 3. Discovery skips test files (`src/probe/discover.ts`)

Today the Express-style scan matches `x.get('/path'` anywhere, including test files and client calls in tests, so those become probes.

**Change.** `listProjectFiles` (or the loop in `discoverTargets`) skips:
- files whose name matches `*.test.*` or `*.spec.*` (for example `todos.test.ts` and `api.spec.js`), everywhere;
- folders named `__tests__`, everywhere;
- folders named `test` or `tests`, **except inside a Next.js router root** (`app/`, `src/app/`, `pages/`, `src/pages/`). Inside a router, a folder name is a URL segment, so `pages/test/index.tsx` is a real `/test` page and must still be found.

Add `test`, `tests` and `__tests__` handling in the way that fits the existing `SKIPPED_DIRS` code, and update the `discoverTargets` doc comment.

## Required tests (Vitest, `packages/engine/test/probe/`)

**Token rule (`compare.test.ts`):**
1. Not masked:
   - `my-first-blog-post-2024-final`;
   - an all-lowercase slug with digits of 24+ characters (e.g. `release-notes-2026-11-30-v2`);
   - an all-lowercase alphanumeric id with no hyphens (e.g. `clh3am8xk0000qwer1234abcd`).
2. Masked:
   - a 24+ character hex id, in lowercase and in uppercase;
   - a mixed-case nanoid-style token of 24+ characters (e.g. `V1StGXR8_Z5jdHi6B-myT2kLq`);
   - a JWT segment (e.g. the header `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9`, and a full `header.payload.signature` where every 24+ segment is masked).
3. All existing volatile-token and normalization tests still pass unchanged. If an existing expectation must change, stop and report it instead of editing it.

**Error line:**
4. Unit tests of `firstErrorLine`:
   - an Express stack (`Error: planted regression` followed by `    at ...` lines) returns the `Error:` line;
   - `TypeError: x is not a function` works;
   - `Error [ERR_HTTP_HEADERS_SENT]: Cannot set headers` works;
   - a log with no error line but a stack frame returns the line before the first frame;
   - a log with neither returns `undefined`;
   - a line over 500 characters is cut.
5. **Planted throw.** Using the fixture app (`test/helpers/probe-fixture.ts`), a route that throws `new Error('planted regression')` only in the new version gives a `new-failure` finding whose `evidence.firstErrorLine` contains `planted regression`. Also check that the error line is still found when the probe writes more than 50 log lines after it.
6. A fails-to-start finding carries `firstErrorLine` when the start log has an error line. A unit test of the evidence builder is enough if a full run is slow.

**Discovery (`discover.test.ts`):**
7. A project contains:
   - `server.js` with a real route;
   - `server.test.js`, `api.spec.ts`, `__tests__/client.js`, `test/helpers.js` and `tests/e2e.js`, each with `x.get('/fake-...')` calls;
   - `pages/test/index.tsx`.

   Discovery finds the real route and the `/test` page, and none of the `/fake-...` routes.

**Test placement.** Put fast unit tests in `test:main`. Anything that starts an app goes into a file already in `test:timing`, or into a new file added to the `test:timing` list in `package.json`.

## Acceptance criteria

- `pnpm typecheck` and `pnpm test` pass from the repo root.
- No shell strings, no new dependencies, no git calls outside `src/git/run.ts`, no writes outside RIRON_HOME or temp directories.
- Nothing else changes in behaviour.

## Report back

- Files changed, and what changed in each.
- Test counts (main and timing) from your own runs.
- Any deviation from this spec and why.
- Anything you could not do.
