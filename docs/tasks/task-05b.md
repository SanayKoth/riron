# Task 5b: Discovery resolves mounted routers (plus an eval dirty-check fix)

Read `CLAUDE.md` first. Its rules are hard requirements. Work in `packages/engine` only. No new dependencies. Background: Task 4 (`docs/tasks/task-04.md`) built discovery; Task 5 (`docs/tasks/task-05.md`) built the evaluation corpus. The eval baseline is in `docs/pm-status.md` ("Eval baseline").

## Problem

`scanExpressRoutes` in `src/probe/discover.ts` finds `<ident>.get('/x', ...)` calls. When routes live in a router mounted at a prefix, it only warns ("router mounted at ... is not resolved") and emits the routes **without** the prefix. Fastify's `register(plugin, { prefix })` isn't detected at all.

So a pure refactor shows up as removed and added routes. In the corpus, `todo-api/clean-router-refactor` and `notes-app/clean-plugin-refactor` show many `only-in-new` and `only-in-reference` verdicts, and the moved routes are no longer really probed.

## 1. Resolve mounts (`src/probe/discover.ts`)

**Express:**
- `X.use('/prefix', IDENT)`, where IDENT is one of:
  - a router created in the same file (`const r = express.Router()`, `Router()` or `express.Router({...})`);
  - a binding from a relative `require('./rel')` or a default or namespace `import IDENT from './rel'`.
- `X.use('/prefix', require('./rel'))` inline.
- `X.use(IDENT)` with no path is a mount at `''`.

**Fastify:** `X.register(IDENT, { prefix: '/prefix' })`, or `await X.register(...)`, where IDENT is a default import or `require` of a relative file. The prefix must be a string literal in an object literal.

**Rules:**
- **Same-file router:** only routes whose receiver identifier is that router (`r.get(...)`) get the prefix. Capture the receiver identifier in the route scan to do this.
- **Required or imported file:** every route in that file gets the prefix (a router file holds one router). The file's routes are emitted **only** with their prefix or prefixes, not also bare.
- **A file mounted at two prefixes** gives both sets of routes.
- **Nested mounts** (a router file that mounts another router) compose prefixes, up to depth 3, with a guard against cycles.
- **Joining:** `/todos` plus `/` gives `/todos`; `/todos` plus `/:id` gives `/todos/:id`. Never a trailing slash (except for `/` itself) and never `//`.
- **Module resolution** for relative specifiers only: the exact path, then `.js`, `.cjs`, `.mjs`, `.ts`, then `/index.` with those extensions. A package specifier is never resolved. Never read outside the project dir; skipped folders (`node_modules` and the rest) stay skipped.
- **Anything not resolvable** keeps today's behaviour: routes emitted bare, plus the existing warning. Examples: a computed prefix, a non-relative module, a same-file Fastify plugin function, a router passed through a variable chain. Add a matching warning for an unresolved Fastify `register` with a `prefix`.
- **Keep it a text scan.** No parser dependency. Update the `discoverTargets` doc comment to list what is and isn't resolved.

## 2. Eval dirty check (`src/eval/runner.ts`)

`engineInfo()` runs `git status --porcelain -- .` from `src/eval/`, so it only sees changes in that folder. Make it check the whole `packages/engine` folder (the package root, found from the module's location). Use `runGit` as today.

## Required tests (Vitest)

**Discovery (`test/probe/discover.test.ts`):**
1. Same-file Express router mounted at `/todos`:
   - its routes come out as `/todos` and `/todos/:id`;
   - a route on `app` in the same file keeps its own path;
   - no bare `/` or `/:id` remains.
2. A required router file (`module.exports = router`) mounted at `/todos`: prefixed routes only, and no "not resolved" warning for it.
3. An ESM `import router from './routes/todos.js'` mount, and an inline `require('./routes/x')` mount.
4. A file mounted at two prefixes gives both sets of routes.
5. A nested mount (`/api` plus `/todos`) gives `/api/todos/...`; a cycle between two router files terminates.
6. Fastify `await app.register(noteRoutes, { prefix: '/notes' })` with a default-imported plugin file: `/notes`, `/notes/:slug`, POST `/notes`, and no bare `/` or `/:slug`.
7. Unresolvable cases keep bare routes and warn:
   - a package specifier, a computed prefix, a same-file Fastify plugin;
   - a Fastify `register` with a prefix whose plugin can't be resolved gets the new warning.
8. Path joining: `/`, `/:id`, a trailing-slash prefix, and the root mount `''`.
9. Existing discovery tests pass. An existing expectation may change **only** where a mount that used to be unresolved is now resolved (for example a warning that disappears). List each such change and the reason in your report. Any other change: stop and report.

**Eval (`test/eval/`):**

10. A dirty file elsewhere in the engine package (a temp copy is fine, or a stubbed git status) marks the results `+uncommitted-changes`.

All 342 existing tests pass, except the discovery expectations allowed by item 9.

## Corpus check (required; the PM repeats it)

Run `pnpm run eval` and compare with the eval baseline in `docs/pm-status.md`:
- `todo-api/clean-router-refactor` has exactly the same probe set as `todo-api/clean-baseline`, every verdict `same`, and no findings.
- `notes-app/clean-plugin-refactor` likewise, compared with `notes-app/clean-baseline`.
- **Every other case** has the same outcome and findings as the baseline. Report any difference with its cause; don't change corpus cases or expectations.

## Report back

Files changed, test counts, any existing expectation that changed and why, the full eval summary, the probe-set comparison for both refactor cases, and anything still unresolved that a realistic Express or Fastify app would hit.
