# Task 7d: Fast checks on dependency-change turns, using the agent's own install

Read `CLAUDE.md` first. Its rules are hard requirements, especially: Riron never modifies the user's project, and never runs an install. Work in `packages/engine`, plus `evals/` for the corpus cases in §6. No new dependencies; if a YAML parser seems needed for pnpm, say so and stop (see §3b). Write full test output to files, and read only the summaries and the failing tests.

**Status: decisions settled by the developer on 2026-12-09 (scope approved; pnpm YAML option A, strictly fail-closed; simulated installs in the corpus with `--ignore-scripts`; bounds approved and defined in §3c).**

## Goal

Today, any change to the lockfile or to `package.json` dependencies makes the whole inspection `could-not-verify` ("dependencies changed; installs are not run yet"). Agents often add a dependency and run the install themselves. In that case the project's `node_modules` already matches the new version, so the new version's fast checks can run, and be compared with the reference's **cached** results. Riron still runs no install.

## Scope, stated plainly

- **Fast checks only.** On a dependency-change turn, **the probe stage stays `could-not-verify`**. The reference app has to be started to be probed, and it can't start without its own dependencies, which the project no longer has. A possible later item: cache reference **probe** results per reference tree (like the check cache), so that a dependency-change turn could compare the new version's probes with cached reference observations. Not in this task; it goes in the backlog.
- **The reference side is never run on a dependency-change turn.** The project's `node_modules` now belongs to the new version, so a reference run with it would be meaningless. Reference results come **only from the cache**.
- **npm and pnpm only.** Yarn (classic and Berry) and Bun stay `could-not-verify`, with the reason "dependency changes are verified for npm and pnpm only". Yarn PnP has no `node_modules` at all.
- No installs, ever. Riron reads the project's `node_modules`; it never writes there.

## 1. When it applies

All four must hold. Otherwise the turn stays `could-not-verify` as today, with the specific reason.
1. The new version's dependencies differ from the reference's (`compareDependencies(reference, new)` is non-empty).
2. The new version's lockfile and `package.json` dependencies equal the **project's** (`compareDependencies(new, project)` is empty), as today.
3. The project's `node_modules` **matches the new lockfile** (§3).
4. **A cached reference result exists** for each check that runs (§2).

## 2. When the reference results aren't cached

- The cache key already includes the reference export's `dependencyHash` (its own lockfile and `package.json`), so a cached entry for the reference tree is exactly a result produced under the reference's own dependencies.
- For each check (build, typecheck, lint, test):
  - **if no cached reference result exists for the current reference tree, the check is `could-not-verify`**, with the reason "dependencies changed and the reference's result for this check is not cached; Riron cannot run the reference with the new dependencies";
  - checks with a cached reference result run and are compared as usual.
- **Test check, related mode:** the cached reference full-suite results are used as today. The new version runs the related tests (or the full suite under the existing fallback rules). A dependency change is not by itself a full-suite trigger.
- **No reference retry, re-verification or sleep re-run on the reference side** (each would run the reference). Where those rules would run the reference, the affected test or check is `could-not-verify` instead, with a reason naming the rule. On the new-version side the rules are unchanged.
- **How often there is a cache hit.** The reference cache is filled when an inspection first runs checks against that reference tree with matching dependencies. A dependency change in the **first** inspection after the reference advances therefore always misses. The report says so ("no cached reference result: the reference was never checked with its own dependencies"). A possible later item: warm the cache by checking the reference when it advances, while the project's dependencies still match it. Backlog, not this task.

## 3. Verifying that `node_modules` matches the new lockfile

The question is whether the project's installed tree is what the new lockfile describes. The answer must be **no** whenever the install was interrupted, partial, or made with a different lockfile.

### 3a. npm (`package-lock.json`, lockfileVersion 2 or 3)
- npm writes the **hidden lockfile** `node_modules/.package-lock.json` at the end of a successful install. An interrupted install leaves either the previous hidden lockfile or none.
- It **matches** only if all of these hold:
  1. **The hidden lockfile exists** and parses as JSON with a `packages` map.
  2. **Same entries:** every `packages` entry of `package-lock.json`, except the root `""` and except `link: true` workspace links (compared by `resolved` target instead), is in the hidden lockfile with the same `version`, and the same `resolved` and `integrity` when present in both.
     - An entry marked `optional: true` may be missing from the hidden lockfile **only if** its folder is also absent (a platform-skipped optional dependency).
     - The hidden lockfile has **no extra entries**.
  3. **Same on disk:** for every entry checked, `node_modules/<path>/package.json` exists and its `version` equals the lockfile's. This catches a hidden lockfile that survived a later interrupted or manual change.
  4. **Not touched after the install:** no package folder directly under `node_modules` (and under `node_modules/@scope/`) has an mtime newer than the hidden lockfile's. This is npm's own rule for trusting its hidden lockfile.
- Any failure gives `could-not-verify` with a short reason, for example "`node_modules` does not match the new lockfile: `express` is 4.21.2 on disk, 4.22.0 in the lockfile", or "no `node_modules/.package-lock.json`: the install may not have finished".

### 3b. pnpm (`pnpm-lock.yaml`)
- pnpm writes its **current lockfile** `node_modules/.pnpm/lock.yaml` and `node_modules/.modules.yaml` at the end of an install.
- **Byte equality is not enough.** On this machine (pnpm 12.21.0), `node_modules/.pnpm/lock.yaml` differs from `pnpm-lock.yaml` in layout: the project lockfile has an extra leading document and settings sections. The comparison is semantic.
- It **matches** only if:
  1. **Both files exist and parse.**
  2. **Same importers:** each importer (`importers.<path>`) has the same resolved `version` for every dependency (`dependencies`, `devDependencies`, `optionalDependencies`) in both files.
  3. **Same packages:** the `packages` entries (keys plus `resolution.integrity` or `resolution.tarball`) and the `snapshots` keys are equal as sets.
  4. **Not touched after the install:** `.modules.yaml` is not older than `node_modules/.pnpm/lock.yaml`, and its `pendingBuilds` list (if present) is empty.
  5. **Same on disk:** for each direct dependency of the root importer, `node_modules/<name>` resolves (it is a symlink into `.pnpm`) to a folder whose `package.json` `version` equals the lockfile's.
- **YAML (decided: a small subset reader, strictly fail-closed).** Riron has no YAML parser and adds none in this task.
  - Write a small reader in its own module (for example `src/checks/pnpm-lock.ts`) for exactly the subset pnpm writes: block mappings, plain and quoted scalars, the multi-document separator `---`, and flow sequences or mappings only where pnpm uses them. `.modules.yaml` is JSON (as on this machine) and is read with `JSON.parse`.
  - **Fail-closed.** Anything the reader does not fully understand gives `could-not-verify` ("the pnpm lockfile uses a construct Riron cannot read"), **never "matches"**. That includes anchors or aliases, tags, block scalars (`|`, `>`), complex keys, unexpected indentation, duplicate keys, tabs, and any `lockfileVersion` other than the version(s) tested against real files. **Checked 2026-12-09:** this repo's `pnpm-lock.yaml` (pnpm 12.21.0) and its `node_modules/.pnpm/lock.yaml` both say `lockfileVersion: '9.0'`. That is the supported version; any other version is `could-not-verify`. If the real files tested show another version, the reader accepts exactly the version(s) it is tested against with real files, and stays fail-closed for everything else.
  - **Multi-document lockfiles.** Under pnpm 12, this repo's `pnpm-lock.yaml` has two documents, each with `lockfileVersion: '9.0'`. The first is an environment document: top-level keys `lockfileVersion`, `importers`, `packages` and `snapshots` (no `settings`), where the only importer, `.`, holds only `configDependencies` and `packageManagerDependencies` (pnpm's own version and its platform binaries). The second holds the project's dependencies. `node_modules/.pnpm/lock.yaml` has only the dependency document.
    - The reader identifies the environment document by exactly that shape and leaves it out of the comparison.
    - More than one dependency document, an environment document with other keys, or a document it can't classify gives `could-not-verify`.
  - **Tests against real files:** this repo's own `pnpm-lock.yaml` and `node_modules/.pnpm/lock.yaml`, copied into test fixtures. They are read, and compared as semantically equal.
  - **A hand-made lockfile with an unsupported construct** (an anchor and alias, and separately a block scalar) gives `could-not-verify`.
  - **Size limit.** If the reader grows beyond a small, clearly tested module (as a guide, about 300 lines with its tests passing), **stop**. Ship npm only in 7d (option C), report, and leave pnpm as a follow-up. The YAML-dependency question goes back to the developer.

### 3c. All package managers
- **The check is read-only and bounded:** stat and read only; at most 2 s and at most 50,000 **package entries**. If it goes over, the result is `could-not-verify` ("too many packages to verify quickly").
  - The entry count means lockfile entries plus the package folders checked, **not files**. A real `node_modules` often holds hundreds of thousands of files; the check never walks files inside packages. It reads one `package.json` per package and stats package folders.
- **The result and reason are recorded** in the checks section (`dependencies: { changed: true, verified: true | false, manager, reason? }`) and printed.
- **Nested `node_modules` folders** of workspaces (`findNodeModulesDirs`): each workspace with its own lockfile entries is covered by the same rules. If that's not possible for a layout, the result is `could-not-verify` for that layout.

## 4. Where it fits

- `src/checks/run.ts`: the `differing` branch (about line 175). When only `compareDependencies(reference, new)` differs, the project matches the new version, and the install is verified (new `src/checks/install.ts`):
  - skip the reference runs;
  - read the cache;
  - mark uncached checks `could-not-verify`;
  - run the new version's checks.
- `src/probe/differential.ts`: unchanged in behaviour. The probe stage stays `could-not-verify` with `DEPENDENCIES_CHANGED_REASON`, and the reason text says why ("probes need the reference app, which can't start without its own dependencies").
- The report and the CLI print the dependency verification line.

## 5. Tests (Vitest; throwaway projects in temp directories, no real installs)

Build fake `node_modules` trees by writing files: package folders with `package.json`, hidden lockfiles, `.modules.yaml`, and pnpm `lock.yaml`.

1. **npm, matching:** a lockfile that adds a package, a hidden lockfile and folders that match, and a cached reference. The new version's checks run, and a new test failure is a `check-regression`. The probe stage is `could-not-verify`.
2. **npm, interrupted install:**
   - the hidden lockfile is still the old one: `could-not-verify`;
   - no hidden lockfile: `could-not-verify`;
   - the hidden lockfile is new, but one package folder still has the old version: `could-not-verify`;
   - a package folder is newer than the hidden lockfile: `could-not-verify`.
3. **npm, optional dependency:** platform-skipped and absent is fine; listed in the hidden lockfile but missing on disk is not.
4. **pnpm, matching:** `.pnpm/lock.yaml` laid out differently from `pnpm-lock.yaml` but semantically equal; checks run.
5a. **pnpm workspace (two importers).** A fixture whose dependency document has two importers (`.` and `packages/app`), each with its own dependencies and its own `node_modules`. The test covers three trees:
    - a matching tree verifies as matching;
    - a tree where only the second importer's installed version differs gives `could-not-verify`;
    - a tree where the second importer's `node_modules` is missing gives `could-not-verify`.
    
    **It must never be a false match:** if the verifier cannot check every importer, the result is `could-not-verify`.
5. **pnpm, partial:** a different integrity on one package, pending builds, or an older `.modules.yaml` each give `could-not-verify`.
6. **No cached reference result:** matching `node_modules`, but an empty cache: every check is `could-not-verify`, with the "not cached" reason. Nothing is run on the reference side, which is asserted by a fake runner that records calls.
7. **Partly cached:** typecheck cached and test not. Typecheck runs and is compared; test is `could-not-verify`.
8. **A rule that would run the reference:** a cached reference failure that the new version fixes (re-verification) gives `could-not-verify` for that test on a dependency-change turn.
9. **Yarn and Bun lockfiles:** `could-not-verify`, with the npm-and-pnpm-only reason.
10. **The project is unchanged:** checksums of the project's `node_modules` markers and `package.json` are the same before and after, timestamps included.
11. **Bounds:**
    - more than 50,000 package entries, or a check over the time limit (injected clock), gives `could-not-verify`;
    - **a realistic tree:** a generated npm project with **thousands of packages** (for example 3,000 entries, nested and scoped, each folder with a few files) verifies as matching **well under 2 s**. Record the measured time.
12. **npm mtime rule and install scripts.** A real `npm install --offline` in a temp project of a local `file:` dependency whose `postinstall` script writes a file into its own package folder (no network, no registry), **with scripts enabled**. Then run the verification and **record what happens**.
    - If the folder's mtime ends up newer than `.package-lock.json` and the result is `could-not-verify`, that is a **known limitation**, not a failure. The test asserts the observed outcome and documents it, and the report says so.
    - If npm writes the hidden lockfile after the scripts run, the result is "matches"; record that too.

All 755 existing tests pass.

## 6. Corpus and evaluation (the PM runs it, under `caffeinate -i`)

**New cases:**
- `todo-api/clean-add-dependency`: adds a small dependency, with the patch also updating the lockfile; the eval installs it in the case's dependency cache, as the agent would. Expectation: `ok`, with checks run, not `could-not-verify`.
- `todo-api/bug-add-dependency-breaks-route`: adds a dependency and breaks a route. Expectation: the test check catches it (`check-regression`).
- `notes-app/clean-dependency-not-installed`: the lockfile changes, but the install was not run. Expectation: `could-not-verify`, never a finding.

The eval runner installs the new lockfile into the case's dependency folder for the first two cases, **with `--ignore-scripts`, as the existing eval dependency cache does, and only in eval-owned folders** (under `~/.riron/evals/deps` or the run's temp folder, never `evals/apps/`). That is the eval simulating the agent; the engine itself still never installs.

**Success:**
- every existing case is unchanged per case against the baseline at `5f7b5af` (v0 `--no-checks` and v1);
- the three new cases meet their expectations, with 0 false positives;
- every change is explained.

## Out of scope

- Probing on dependency-change turns: it stays `could-not-verify`. The later item is cached reference probe results.
- Warming the reference cache when the reference advances: a later item.
- Yarn, Bun and Yarn PnP.
- Running any install.
