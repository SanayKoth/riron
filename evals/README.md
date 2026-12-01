# Riron evaluation corpus (v0)

A fixed set of small apps and changes. Each change goes through `diffProject`, and a scorer turns the results into the engine-quality numbers (suspected precision, false positives per 100 inspections, planted-bug recall). The corpus holds clean, intended changes next to planted bugs, so it measures false positives as well as catches.

The corpus records **ground truth, not what today's engine can do**. Some planted bugs cannot be caught by the v0 generated probes. That is deliberate: it keeps recall honest and will measure later work. Never change a case's expectation or tags, or drop a case, to make the engine look better.

## Layout

```
corpus.json            corpus version, the app list and each app's recipe
apps/<app>/            the base app: source, package.json, package-lock.json (node_modules is ignored)
cases/<app>/<case>/    case.json and change.patch (no patch for clean-baseline)
```

Apps: `todo-api` (Express 4, CommonJS) and `notes-app` (Fastify 5, ESM, with a CLI). Their dependencies belong to the apps, not to Riron: exact versions pinned in each app's own `package-lock.json`.

Each app has 10 bugs, 10 clean changes and `clean-baseline` (no change at all).

## Running it

From `packages/engine`:

```
pnpm run eval [--app <name>] [--case <id>] [--repeat N] [--json]
pnpm run eval:score <results.json> [--json]
```

For each case run the runner copies the base app to a temp folder (outside any git repository), clones the cached `node_modules` into it, makes a git commit as the reference, applies `change.patch` as an uncommitted change, and calls `diffProject` with the app's recipe and a fresh temp Riron home. Temp copies and homes are deleted afterwards.

Results go to `<RIRON_HOME>/evals/<timestamp>-<hex>/` (`results.json` and `score.json`). The runner never writes inside the repository. Dependencies are installed once per app per lockfile with `npm ci --ignore-scripts` into `<RIRON_HOME>/evals/deps/`; the first run needs the network. Runs are not sandboxed: only run code you trust.

Exit code 0 when every case run finished (whatever the scores), 2 if any run is an `error` or the arguments are wrong. A full corpus run takes about 2.5 minutes.

## A case

`case.json` holds the id (`<app>/<folder>`), `type` (`bug` or `clean`), a description, the expectation and, for bugs, four tags. See `docs/tasks/task-05.md` for the format and the matching rules. In short:

- `expect.findings` are alternatives; the bug is caught when at least one appears in the report. `"kind": "any"` accepts a finding of any kind on that probe.
- `expect.alsoValid` lists side-effect findings that are also correct (or `"any"`). Any other finding is a false positive, even on a bug case.
- A HTTP probe matches by method and path. An entry segment `:name` matches any value; a concrete entry segment matches only a probe that really sent that value.

## Adding a case

1. Copy the base app to a scratch folder, `git init` and commit it.
2. Make the change, then `git add -A && git diff --cached > change.patch` (never write hunks by hand). The patch must not touch `package-lock.json`, files outside the app, or the dependency fields.
3. Add `cases/<app>/<folder>/case.json`. Folder names start with `bug-` or `clean-`.
4. Run `pnpm test` (the corpus validation test checks the format, that every patch applies, and the counts per app) and `pnpm run eval --case <id>`.
