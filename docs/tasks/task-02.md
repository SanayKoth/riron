# Task 2: hook receiver and settle detector

Read `CLAUDE.md` first. Its rules are hard requirements. You are implementing this task in `packages/engine` only.

## Objective

When Claude Code finishes a turn in a project, Riron hears it (a Claude Code `Stop` hook), waits until the project's files have been quiet for a while ("settled"), and then snapshots and exports the project using the existing Task 1 snapshot module. Everything runs locally, and nothing is written to the user's project.

Pieces:

1. Part 0: locale hardening of git calls.
2. Riron home and config (`~/.riron`).
3. A localhost HTTP server that receives hook events.
4. The `riron-hook` forwarder, the tiny program Claude Code runs as the hook.
5. The settle detector.
6. Two CLIs: `watch` and `hooks-config`.

## Facts about Claude Code hooks (checked against code.claude.com/docs/en/hooks on 2026-11-18)

- Hooks receive one JSON object on stdin. Common fields: `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `permission_mode`, and sometimes `agent_id` and `agent_type`. Treat every field except `hook_event_name` as optional, and ignore unknown fields.
- `Stop` fires when the main agent finishes responding. It does not fire on a user interrupt. API errors fire `StopFailure` instead. Extra fields: `stop_hook_active` (bool), `last_assistant_message` (string), `background_tasks` (array), `session_crons` (array).
- `SubagentStop` fires when a subagent finishes. Extra fields: `stop_hook_active`, `agent_id`, `agent_type`, `agent_transcript_path`, `last_assistant_message`.
- `UserPromptSubmit` has an extra field, `prompt`.
- Exit code 2 from a Stop hook makes Claude keep working. On UserPromptSubmit, plain-text stdout on exit 0 is injected into Claude's context. So the forwarder must always exit 0 and must never write to stdout.
- Settings format: `{"hooks": {"Stop": [{"hooks": [{"type": "command", "command": "...", "args": [...], "timeout": 5}]}]}}`. Stop and UserPromptSubmit take no `matcher`. When `args` is present, the command runs in exec form with no shell.

## Part 0: locale

- `src/git/run.ts` already sets `LC_ALL=C`. Also set `LANG=C`, and drop any inherited `LANGUAGE` variable (GNU gettext honours `LANGUAGE` over `LC_ALL` in some setups).
- Test: run `captureSnapshot` on a repo with a nested commit-less repo while `process.env` has `LANG`, `LC_ALL` and `LANGUAGE` set to `de_DE.UTF-8` / `de` (use `vi.stubEnv`). The nested path must still be excluded with a warning. Also assert, via a unit test of the env builder (export it if needed), that `LC_ALL`, `LANG` are `C` and `LANGUAGE` is absent.

## Riron home: `src/home/`

- Home dir: `process.env.RIRON_HOME` if set, else `~/.riron`. Created with mode `0700` if missing.
- `token`: 32 random bytes as 64 lowercase hex characters (`crypto.randomBytes`), created on first use with mode `0600` (create with `flag: 'wx'` and `mode: 0o600`, so it never overwrites an existing token). If the file exists, read it. If its mode is not `0600`, `chmod` it to `0600`. If its content is not 64 hex characters, throw a clear error and do not overwrite it.
- `engine.json`: `{ "port": number, "pid": number, "startedAt": ISO string }`, written atomically (write a temp file in the same dir, then rename) with mode `0600` when the server starts listening. It is removed on shutdown, and only if it still contains our pid.
- `hook-errors.log`: append-only log for the forwarder. If it is larger than 1 MB before a write, truncate it to empty first.
- `snapshots/`: export root (see `watch`).

## Server: `src/server/`

- Node `http` only, no frameworks. Listen on host `127.0.0.1`, port `0`. Expose the actual port.
- Only `POST /hooks/claude`. Any other path gets 404. Another method on that path gets 405.
- Checks, in this order:
  1. Any `Origin` header gets 403.
  2. A missing or wrong `X-Riron-Token` gets 401. Compare in constant time: hash both values with SHA-256, then use `crypto.timingSafeEqual`, so length isn't leaked either.
  3. A body over 1 MB gets 413. Enforce this while streaming (a `Content-Length` over the limit is rejected immediately, and the stream is cut off once the limit is crossed). Make the limit a single exported constant.
  4. A non-JSON body, a non-object body, or a missing or non-string `hook_event_name` gets 400.
  5. Otherwise respond 204 immediately, then process the event asynchronously. Errors in processing must never crash the server; log them.
- Validation is defensive. Pull out `hook_event_name`, `session_id`, `cwd`, `transcript_path`, `stop_hook_active`, `last_assistant_message` and `agent_type`, keeping each only if it has the right type. A wrong-typed optional field is dropped, not a 400.
- Normalized event kinds: `Stop` becomes `stop`, `SubagentStop` becomes `subagent-stop`, `UserPromptSubmit` becomes `prompt-submit`, and everything else (including `StopFailure`) becomes `other`, keeping the original name.
- The server emits normalized events (`EventEmitter` or a callback). It does not know about settling.

## Forwarder `riron-hook`: `src/hook/riron-hook.ts`

- Self-contained: imports only `node:` built-ins and no relative imports. Use only erasable TypeScript syntax (no enums, namespaces or parameter properties). That way Node 24 can run it directly with `node --no-warnings src/hook/riron-hook.ts` (type stripping), and `pnpm build` also emits it.
- Behaviour:
  1. Start a hard deadline at process start. After 1000 ms, call `process.exit(0)` no matter what.
  2. Read stdin to the end, capped at the server limit; if the cap is exceeded, log and exit 0.
  3. Read `engine.json` and `token` from the Riron home. The home is `--home <dir>` if passed, else `RIRON_HOME`, else `~/.riron`.
  4. POST the raw stdin bytes to `http://127.0.0.1:<port>/hooks/claude` with `Content-Type: application/json` and `X-Riron-Token`.
  5. Exit 0.
- It always exits 0 and never writes to stdout. On any failure (missing `engine.json`, connection refused, timeout, non-204 status, bad stdin), append one line to `hook-errors.log`: an ISO time, the event name if parseable, and the error. It writes nothing anywhere else. If it can't even write the log, it stays silent and still exits 0.
- Keep the `exit(0)` path free of `await`s that could hang. The deadline timer must not be `unref`'d.

## Settle detector: `src/settle/`

- Keep one detector per project root. Resolve the root from the event's `cwd` with `git rev-parse --show-toplevel`, going through `runGit` (never call git directly). An event with no `cwd`, or a `cwd` that isn't in a git repo, is logged and ignored.
- States per project: `idle` and `settling`.
  - `stop`: if idle, start watching and start the quiet timer. If settling, restart the timer. Remember the latest `sessionId` and the first `stopReceivedAt` of the current settle.
  - A file change while settling restarts the timer. Ignore any change whose path has a `.git` or `node_modules` segment. Use `fs.watch(root, { recursive: true })` (supported on macOS). A `null` filename counts as a change.
  - `prompt-submit` while settling cancels: stop the timer and the watcher, go idle, and emit `cancelled`.
  - `subagent-stop` and `other` are only logged and never change state.
  - Timer fires: stop the watcher, go idle, and emit `settled` exactly once with `{ projectRoot, sessionId, stopReceivedAt, settledAt }`. Several stops during one settle coalesce into one `settled`.
- Watch only while settling, so idle cost is near zero. Close every watcher on `dispose()`.
- Default quiet window is 15,000 ms, configurable.
- The timer (`setTimeout`/`clearTimeout`, or a small clock interface) and the watcher factory are injectable, so unit tests use fake time and fake watchers. The integration test uses real ones.
- Emit state changes (`settling`, `restarted`, `cancelled`, `settled`) so `watch` can print them.

## CLIs

Add both to the package scripts: `"watch": "tsx src/cli/watch.ts"` and `"hooks-config": "tsx src/cli/hooks-config.ts"`.

`watch [--quiet-ms N]`:
- Ensures the home and token exist, starts the server, writes `engine.json`, and starts a settle detector manager.
- Prints one line per received event (kind, original name, session id, cwd) and per state change.
- On `settled`: `captureSnapshot(projectRoot)`, then `exportSnapshot` to `<home>/snapshots/<project>/<treeId>`. `<project>` is the root's basename plus `-` plus the first 8 hex characters of the SHA-256 of the absolute root path, so two projects with the same name don't collide. If that folder already exists, skip the export and say so. Print the treeId, the path and any warnings. Before the first export into a project's folder, run `cleanupIncompleteExports` on it. Capture or export errors are printed and do not stop the engine.
- On SIGINT/SIGTERM: close the server and watchers, remove `engine.json`, and exit 0.

`hooks-config`:
- Prints (never writes) a JSON snippet for `.claude/settings.local.json` that registers the forwarder for `Stop`, `SubagentStop` and `UserPromptSubmit`. Each entry is `{"type": "command", "command": <process.execPath>, "args": ["--no-warnings", <absolute path to src/hook/riron-hook.ts>], "timeout": 5}`. If `RIRON_HOME` is set, append `"--home", <dir>` to `args`.
- Prints a one-line note to stderr saying which file to paste it into. Stdout is the JSON only.

## Constraints

- No new runtime dependencies. If you believe a dev dependency is needed, stop and say why instead of adding it.
- All git calls go through `src/git/run.ts`. No `exec` or `spawn` with a shell anywhere in `src`. Tests may spawn `node` with `execFile` or `spawn` (no shell).
- Writes go only to the Riron home, the OS temp dir, and export folders under the Riron home. Nothing is ever written into a watched project.
- Do not change the Task 1 snapshot behaviour or its tests, except for Part 0.
- Do not add the hooks to any real project's settings. Tests use temp dirs and set `RIRON_HOME` to a temp dir; they must never touch the real `~/.riron`.
- Do not commit.

## Required tests (Vitest, in `packages/engine/test/`)

Server:
- No token gets 401. A wrong token, including one of the right length, gets 401.
- An `Origin` header gets 403, even with a valid token.
- A body over 1 MB gets 413.
- `GET /hooks/claude` gets 405, and an unknown path gets 404.
- Invalid JSON, or a missing `hook_event_name`, gets 400.
- A valid Stop gets 204 and the event is emitted, normalized.
- The server's `address()` is `127.0.0.1`.

Forwarder (spawn it as a real child process: `process.execPath --no-warnings src/hook/riron-hook.ts --home <tmp>`):
- It exits 0 in under 1.5 s with empty stdout when `engine.json` is missing, when the port is closed (connection refused), and when the server accepts but never responds. Each case writes a line to `hook-errors.log`.
- It delivers the exact payload bytes with the correct token to a real server (assert on the received body and header).

Settle (fake timers and fake watcher):
- A stop followed by quiet settles exactly once, with the right payload.
- A file change restarts the timer (it settles later, not earlier).
- A prompt-submit cancels, and nothing settles afterwards.
- A subagent-stop alone never settles.
- Three stops coalesce into one settle, and `stopReceivedAt` is the first stop.
- A `cwd` in a subfolder resolves to the repo root (real temp repo).
- Changes under `.git/` and `node_modules/` don't restart the timer.

Integration: a real temp repo, a real server, a real forwarder process, real `fs.watch`, and a 300 ms window. A Stop goes through the forwarder and the repo settles once. Assert the export from the settled handler (or the `watch` wiring function) contains a file written before the stop. Assert the repo's fingerprint (`expectRepoUntouched`) is unchanged.

Home:
- The token is 64 hex characters with mode `0600`. A second call returns the same token.
- A token file with mode `0644` is fixed to `0600`.
- `engine.json` is written on listen and removed on shutdown.

Locale: see Part 0.

## Acceptance criteria

- `pnpm typecheck` and `pnpm test` pass on Node 24. All existing tests still pass.
- Every required test exists and asserts real behaviour (status codes, emitted events, file contents, modes, timings), not just "no throw".
- Grep-clean for: `shell: true`, `exec(`, `execSync`, and git invoked outside `src/git/run.ts`.

## Report back

- The files added and changed, each with one line on its purpose.
- Test counts before and after, and the exact commands you ran.
- Any deviations from this spec, and why.
- Anything you couldn't test, and anything you're unsure about.
- Any dependency you wanted (none should be added).
