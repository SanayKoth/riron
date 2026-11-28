# Task 3b: run harness follow-ups

Read `CLAUDE.md` first. Its rules are hard requirements. Work in `packages/engine` only. This is a small follow-up to Task 3 (`docs/tasks/task-03.md`); do not change anything else.

## 1. Detect the port the app actually listens on

Problem, reproduced by hand: an app that ignores `$PORT` and hard-codes `listen(3000)`:
- with `ready: {kind: "http"}` ends in a bare `start-timeout` with no reason;
- with `ready: {kind: "log"}` is reported **ready** at the assigned URL, where nothing listens;
- started twice, the second copy dies with EADDRINUSE on 3000, is pointlessly retried, and is reported as a plain `exited`.

Riron must never report a run as ready unless the assigned port is served by the app's own process tree, and it must say clearly when it can't verify.

Changes:
- `src/run/process.ts`: add `listListeningPorts(pids: number[]): Promise<Map<number, number[]>>` (port to owning pids) using `execFile('/usr/sbin/lsof', ['-nP', '-a', '-iTCP', '-sTCP:LISTEN', '-p', pids.join(','), '-Fpn'])`. lsof exits 1 when nothing matches: treat that as an empty result. Parse the `-F` output (`p<pid>` lines, then `n<addr>:<port>` lines; addresses may be `*`, `127.0.0.1`, `[::1]` and so on). Unit-test the parser on fixed sample text, including IPv6 and `*`.
- Readiness (both kinds): the run is ready only when the existing condition holds (HTTP response or log match) and the assigned port is in the listening set of the tree's pids (the `TreeTracker` targets). Check the listening set on the existing 250 ms readiness loop, or every 500 ms for log readiness.
- New status `could-not-verify`, with a new `reason: string` field on `StartResult` (also allowed on other failures). Use it when:
  - the tree listens on one or more TCP ports but not the assigned one, continuously for 3 s. The reason names the ports, e.g. `the app listens on port 3000, not the assigned port 58895 (it ignores $PORT). Riron can't run two copies side by side, so this run can't be verified. Make the start command use $PORT, or set the port in the recipe.`;
  - the app exits with EADDRINUSE for a port other than the assigned one (parse `EADDRINUSE` plus `:<port>` from the log). Reason: `port 3000 is already in use (another copy of the app, or your own dev server), and the app ignores $PORT`. Do not retry in this case. Keep the single retry only when the EADDRINUSE is for the assigned port.
  - If the start timeout passes while the tree listens only on other ports, use `could-not-verify` with that reason instead of `start-timeout`.
- Add `listeningPorts: number[]` (the tree's listening ports at the moment of the result) to `StartResult`.
- CLI: print `could not verify: <reason>` for that status, and print the reason for any failure that has one. Exit code 1.
- Apps that listen on the assigned port **and** other ports (for example a dev server's websocket port) are fine: ready as before, with all ports in `listeningPorts`.

Tests (timing group, real processes):
- A fixture that hard-codes a port (pick a free one in the test and write it into the fixture) with http readiness gives `could-not-verify` within about 5 s (well before a 30 s start timeout), the reason names that port, and the process is dead afterwards.
- The same fixture with log readiness (`listening on \d+`) gives `could-not-verify`, not `ready`.
- Two copies: start copy 1 of the hard-coded fixture with the port already taken by a plain `net` server the test holds open. The copy exits with EADDRINUSE and gives `could-not-verify` with the "already in use" reason, with no retry (assert the fixture ran once, using a counter file as in the existing EADDRINUSE test).
- A fixture listening on the assigned port plus a second fixed port is `ready`, and `listeningPorts` contains both.
- The existing EADDRINUSE-retry test (assigned port) still passes.

## 2. Inherited shell secrets: prove the allowlist

The env is already built from an allowlist (`buildRunEnv` takes only PATH from the base). Add tests that prove it end to end, not only through the `baseEnv` parameter:
- Harness test (timing group): `vi.stubEnv('RIRON_TEST_SECRET', 'leak')` and `vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'leak-aws')`, then call `startApp` **without** `baseEnv`, so it uses the real `process.env`. The fixture echoes its env on `/env`. Assert neither key is present and no value contains `leak`.
- Exact key set: for a fixture started directly with `[process.execPath, 'server.js']` (no npm in between), assert that the set of keys the app sees is exactly: `PATH HOME TMPDIR LANG TZ CI BROWSER FORCE_COLOR NO_UPDATE_NOTIFIER NEXT_TELEMETRY_DISABLED HOST NODE_OPTIONS PORT`, plus the `.env.example` fakes, plus `recipe.env` keys. Allow `__CF_USER_TEXT_ENCODING`, which macOS adds to every process. Nothing else.
- CLI test (timing group): spawn the `run` CLI as a child process with `RIRON_TEST_SECRET=leak` in its env and `--once`, using a fixture that writes its env to a file in a temp dir given through `recipe.env`. Assert the file has no `RIRON_TEST_SECRET` and no `leak` value.

## 3. Memory limit: prove a child process is the one killed

Strengthen the existing test `counts the memory of the whole tree, not just the main process`: the child writes its pid to a file, the parent stays small. Assert the end reason is `memory-limit` with `rssMb` over the limit, that the child's pid and the parent's pid are both dead afterwards, and that the parent's own RSS (from `listProcesses` just before the kill, or sampled in the test while it runs) stayed under the limit, so the kill came from counting the tree.

## Constraints

- No new dependencies. Child processes only through `execFile` or `spawn` with an argv array, no shell; `lsof` by absolute path.
- Writes only to the Riron home and temp dirs. Tests use temp homes and never touch `~/.riron`.
- Timing-sensitive tests go in the `test:timing` group (update both scripts if you add files). Do not loosen existing assertions.
- Do not commit.

## Acceptance

- `pnpm typecheck` and `pnpm test` pass on Node 24, twice in a row. All 169 existing tests still pass.
- Grep-clean: no `shell: true`, `exec(`, `execSync`, `spawnSync`; git only in `src/git/run.ts`.

## Report back

Files changed with one line each, test counts before and after, exact commands and results, deviations and why, anything untested or uncertain.
