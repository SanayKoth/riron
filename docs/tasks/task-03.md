# Task 3: run harness

Read `CLAUDE.md` first. Its rules are hard requirements. You are implementing this task in `packages/engine` only.

## Objective

Given a snapshot export (from Task 1) and a start recipe, Riron starts the app in a fresh throwaway copy, on a random port, with a stripped environment, detects when it is ready, enforces time and memory limits, and afterwards kills the whole process tree and deletes the copy. Later tasks use this to start the "before" and "after" versions side by side and send probes to them. This task does not send probes, compare anything, or run installs.

Platform: macOS only for Milestone 1 (APFS clone copies, `ps`). Keep the macOS-specific bits in small, clearly named functions so another OS can be added later.

## Decisions already made (do not change)

- **The app never runs inside the export.** Exports are durable and shared by several runs. Each run gets its own copy under `<home>/runs/<runId>/app`, made with an APFS clone (`/bin/cp -c -R <src> <dst>` via `execFile`, no shell). This gives each run fresh files and seed data.
- **No dependency installs in this task.** Installing runs the project's own (possibly agent-written) install scripts, which is a security decision for later. Instead, clone the user's project `node_modules` (read only from the project; the clone goes into the run copy). If `node_modules` is missing in the project, fail with a clear `deps-missing` result. If the lockfile (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, or `bun.lock`) or `package.json` `dependencies`/`devDependencies` in the export differ from the project's, still run, but include a `deps-mismatch` warning.
- **Riron's own spawn never uses a shell.** The recipe's command is an argv array. (`npm run dev` itself runs the script through a shell; that is the project's own behaviour and fine.)
- **No sandbox claims.** The environment is stripped and limits apply, but the app can still read files the user can read and use the network. Say so in the CLI output on every run: `Note: runs are not sandboxed; only run projects you trust.`

## Pieces

All new code goes under `src/run/`, plus one CLI.

### 1. Recipe: `src/run/recipe.ts`

A recipe is plain JSON data:

```ts
type Recipe = {
  command: string[];            // argv, e.g. ["npm", "run", "dev"]; command[0] resolved via the stripped PATH
  cwd?: string;                 // relative to the app root, default "."; must stay inside it
  env?: Record<string, string>; // extra values, applied after fakes
  portEnv?: string;             // env var that receives the port, default "PORT"
  ready: { kind: "http"; path?: string } | { kind: "log"; pattern: string };
  startTimeoutMs?: number;      // default 60000
  maxRunMs?: number;            // default 600000; kill after this no matter what
  memoryLimitMb?: number;       // default 2048, whole process tree RSS
};
```

- `validateRecipe(unknown)`: returns a typed recipe or throws with a clear message. Reject an empty command, non-string args, a `cwd` that escapes the root (`..` or absolute), unknown `ready.kind`, and non-positive limits. Test this.
- `suggestNodeRecipe(projectDir)`: reads `package.json` and the lockfile to guess a recipe. Package manager from the lockfile (pnpm, yarn, bun, else npm). Script preference: `dev`, then `start`, then `serve`. Returns `{ recipe, reasons: string[] }` or `{ recipe: null, reasons }` when nothing fits. It only suggests; nothing is saved or confirmed in this task.

### 2. Environment: `src/run/env.ts`

`buildRunEnv({ base, runDir, port, recipe, appRoot })` returns a fresh env object. It does not start from `process.env` minus a denylist; it starts empty and adds only:

- `PATH` from `base`, unchanged (so node, npm and pnpm resolve as they do for the user);
- `HOME` = `<runDir>/home` (created), `TMPDIR` = `<runDir>/tmp` (created), so tools don't read `~/.npmrc` or other dotfiles through `HOME`;
- `LANG=en_US.UTF-8`, `TZ=UTC`, `CI=1`, `BROWSER=none`, `FORCE_COLOR=0`, `NO_UPDATE_NOTIFIER=1`, `NEXT_TELEMETRY_DISABLED=1`, `HOST=127.0.0.1`;
- `NODE_OPTIONS=--max-old-space-size=<memoryLimitMb>`;
- fakes: for each key in the app root's `.env.example`, `.env.sample` or `.env.template` (simple `KEY=...` lines; ignore comments and blanks), set `KEY=riron-fake-<lowercase key>`. Never read `.env` or `.env.local` even if present.
- `recipe.env`, then `<portEnv>=<port>`.

Test that a secret in `base` (for example `ANTHROPIC_API_KEY`, `AWS_SECRET_ACCESS_KEY`, `GITHUB_TOKEN`) never appears, that the fakes appear, and that `PATH` is kept.

### 3. Run copy and dependencies: `src/run/workspace.ts`

- `prepareRunWorkspace({ home, exportDir, projectRoot })` creates `<home>/runs/<runId>/` (`runId` is time plus random hex), clones the export to `app/`, then clones `<projectRoot>/node_modules` to `app/node_modules`. It also handles nested `node_modules` of workspace packages: clone every `node_modules` directory found under the project, skipping those inside other `node_modules` and `.git`, to the same relative path. Returns `{ runId, runDir, appRoot, warnings }`.
- It refuses an `exportDir` or run dir that is inside `projectRoot`. It reads from `projectRoot` and never writes there.
- `removeRunWorkspace(runDir)` deletes it, and only if it is under `<home>/runs/`.

### 4. Process supervision: `src/run/process.ts` and `src/run/harness.ts`

`startApp({ home, exportDir, projectRoot, recipe })` returns a handle; `handle.stop()` cleans up. Behaviour:

1. Pick a port: listen on `127.0.0.1:0`, read the port, close. (Small race, acceptable; retry once if the app fails with EADDRINUSE in its output.)
2. Prepare the workspace and env, then `spawn(command[0], command.slice(1), { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })`. `detached: true` puts the app in its own process group.
3. Capture stdout and stderr into one in-memory log, capped at 1 MB total (keep the first 256 KB and the latest bytes; mark the cut). Also write the capped log to `<runDir>/app.log`.
4. Readiness:
   - `http`: poll `http://127.0.0.1:<port><path or "/">` every 250 ms; any HTTP response (any status) means ready. Per-request timeout of 2 s.
   - `log`: the `pattern` regex matches the combined output.
   - If the process exits first, the result is `exited` with the code or signal. If `startTimeoutMs` passes, the result is `start-timeout`. Both stop the run and keep the log in the result.
5. Limits, while running:
   - Memory: every 1 s, sum RSS across the process tree (see below). Over `memoryLimitMb`: kill the tree, result `memory-limit`.
   - Time: after `maxRunMs`, kill the tree, result `time-limit`.
6. Result object, returned from `startApp` once ready or failed: `{ status: "ready" | "exited" | "start-timeout" | "memory-limit" | "time-limit" | "deps-missing" | "spawn-error", url?, port, runId, logTail, warnings, startMs }`. Later limit kills are reported through the handle (an event or a promise), not by throwing.

Process tree:
- `listProcesses()`: one `execFile('/bin/ps', ['-A', '-o', 'pid=,ppid=,pgid=,rss='])`, parsed. Unit-test the parser on fixed sample text.
- Descendants of the app pid are found by walking ppid links, plus anything with the app's pgid.
- `killTree`: send SIGTERM to the process group (`process.kill(-pgid, 'SIGTERM')`) and to each descendant pid not in the group, wait up to 3 s, then SIGKILL anything still alive. Ignore ESRCH. Afterwards confirm with `listProcesses()` that none remain; if some do, include their pids in a warning.
- Note: a grandchild that daemonizes (its parent dies, so it is re-parented to pid 1 and leaves the group via setsid) escapes both checks. Record the descendant set at each memory poll, and also kill any pid seen in an earlier poll that is still alive. Test this case.

### 5. Orphan reaping: `src/run/reaper.ts`

If the engine crashes, app processes would keep running. When a run starts, write `<runDir>/run.json` with `{ pid, pgid, port, startedAt, command }`; delete the whole run dir on stop. `reapStaleRuns(home)` (called by the CLI at startup) goes through `<home>/runs/*/run.json`, and for each run whose process group still exists, kills that group, then removes the run dir. Before killing, check that the pid's command (`ps -o command= -p <pid>`) still contains `command[0]`'s basename, so a reused pid is not killed. Run dirs with no `run.json` older than 1 hour are removed.

### 6. CLI: `src/cli/run.ts`

Script `"run": "tsx src/cli/run.ts"`. Usage:

```
run <projectRoot> [--recipe <file.json>] [--export <dir>] [--once]
```

- With no `--export`: capture and export the current project state using the Task 1 functions into `<home>/snapshots/<project>/<treeId>` (reuse the `watch` helpers for the folder name), then run that.
- With no `--recipe`: use `suggestNodeRecipe`, print the recipe and the reasons, and use it.
- Prints the sandbox note, the recipe, the run id, then `ready at http://127.0.0.1:<port> in <ms> ms` or the failure status and last 40 log lines.
- `--once`: stop right after ready (or failure) and print a summary, including whether the tree kill left nothing behind. Exit 0 if ready, 1 otherwise.
- Without `--once`: stay up until Ctrl-C, then stop cleanly. SIGINT/SIGTERM must always kill the tree and delete the run dir.

## Constraints

- No new dependencies. If you think one is needed, stop and say why.
- Every child process goes through `execFile` or `spawn` with an argv array and no shell. `cp` and `ps` are called by absolute path (`/bin/cp`, `/bin/ps`).
- Git calls still go only through `src/git/run.ts` (this task should need none beyond the existing snapshot functions).
- Writes only go to the Riron home (`runs/`, `snapshots/`) and the OS temp dir. Never into `projectRoot`. Tests set `RIRON_HOME` (or pass `home`) to a temp dir and never touch the real `~/.riron`.
- Do not change Task 1 or Task 2 behaviour or their tests.
- Keep `pnpm test` reliable on an 8 GB machine: any test that measures time or kills processes goes into the `test:timing` group (add the files to both scripts' lists in `package.json`). Do not loosen existing assertions.
- Do not commit.

## Required tests (Vitest, in `packages/engine/test/run/`)

Fixture apps are tiny dependency-free Node scripts written into temp dirs by the tests (the `command` is `[process.execPath, "server.js"]`). No network installs in tests.

Recipe and env (unit):
- `validateRecipe` accepts a good recipe and rejects each bad case listed above.
- `suggestNodeRecipe` picks pnpm/yarn/npm from the lockfile, prefers `dev` over `start`, and returns null with a reason when no script fits.
- `buildRunEnv`: secrets in base are absent, fakes from `.env.example` present, `.env` never read (put a distinctive value in it and assert it is absent), `PATH` kept, port set via `portEnv`.
- `ps` parser on fixed sample output.

Harness (real processes, `test:timing` group):
- An HTTP fixture becomes ready; the result has `status: "ready"`, a working `url` (fetch returns the fixture's body), and the port matches the env the app saw (the fixture echoes `process.env` minus nothing on `/env`; assert no secret from the test's base env leaked and `HOME` is the run's home).
- A log-readiness fixture becomes ready when it prints the pattern.
- A fixture that exits with code 3 gives `exited` with code 3 and its output in `logTail`.
- A fixture that never listens gives `start-timeout` (use a 1 s timeout).
- A fixture whose RSS grows past a small limit (for example 200 MB, allocating Buffers) gives `memory-limit` and is dead afterwards.
- `maxRunMs` of 1.5 s gives `time-limit`.
- Tree kill: a fixture that spawns a child, which spawns a grandchild, plus one detached grandchild (`detached: true`, parent exits). After `stop()`, none of those pids are alive (check with `process.kill(pid, 0)`), and the port is free.
- Workspace: the run copy contains the export's files and a cloned `node_modules` (fixture module resolvable with `require`). Writing a file in the run copy does not change the export or the project. The run dir is gone after `stop()`.
- `deps-missing` when the project has no `node_modules`; a `deps-mismatch` warning when the export's lockfile differs.
- Reaper: write a `run.json` for a live detached fixture process, call `reapStaleRuns`, and assert the process is dead and the run dir removed. A `run.json` pointing at a pid whose command doesn't match is not killed.
- Integration: a real temp git repo containing an HTTP fixture app and a fake `node_modules`, snapshotted and exported with the Task 1 functions, started via `startApp`, fetched, stopped. Assert `expectRepoUntouched` (the repo fingerprint is unchanged).

## Acceptance criteria

- `pnpm typecheck` and `pnpm test` pass on Node 24. All 80 existing tests still pass.
- Every required test exists and asserts real behaviour (statuses, exit codes, fetched bodies, pids dead, files present or absent), not just "no throw".
- Grep-clean: no `shell: true`, `exec(`, `execSync`, or `spawnSync` with a string; git only in `src/git/run.ts`.
- No process left behind after `pnpm test` (the tests themselves assert their pids are dead).

## Report back

- The files added and changed, each with one line on its purpose.
- Test counts before and after, and the exact commands you ran.
- Any deviations from this spec, and why.
- Anything you couldn't test, and anything you're unsure about.
- Any dependency you wanted (none should be added).
