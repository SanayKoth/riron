# Task 6c: Persistent per-project object store; nothing written inside `.git`, timestamps included

Read `CLAUDE.md` first. Its rules are hard requirements, especially the new one: Riron never writes anything inside the user's `.git` (the git common dir), metadata included, so no new files or folders, no content changes and no timestamp changes. Work in `packages/engine` only. No new dependencies. Task 6b (uncommitted, in the working tree) is the starting point; 6b and 6c are committed together.

## Why

Task 6b sends new objects to a Riron folder, but lists the repository's objects as a read-only alternate. Git then "freshens" every existing object it meets by updating its mtime, through alternates too, with no setting to turn it off. On the Express playground, two `diff` runs touched 6 of 47 `.git` files; on a packed repository they touch the `.pack` file. Backup and sync tools (Time Machine, iCloud) then copy those files again after every agent turn, often the large pack file. Decided 2026-12-02: capture must not consult the repository's objects at all.

## 1. Capture uses a persistent store, no alternates

- **The store:** `GIT_OBJECT_DIRECTORY` for capture and for snapshot export is `<home>/snapshots/<projectFolder>/objects` (mode `0o700`), one per project, reused across captures. Set **no** `GIT_ALTERNATE_OBJECT_DIRECTORIES`. Remove `findRepositoryObjectDirs` and every use of alternates for capture and export. Keep `runGit`'s `alternateObjectDirs` option only if something still needs it; otherwise remove it. Keep the env scrub of both variables either way.
- **First and later captures:** the first capture writes every blob and tree. Later captures write only objects the store doesn't have; git freshening the store's own files is fine.
- **`objectRoot`:** engine callers pass `<home>/snapshots/<projectFolder>` as today. The store is `<objectRoot>/objects`. Library and test default: `tempRoot`, then the OS temp folder, as today.
- **`Snapshot.objectDir`** points at the store. `alternateObjectDirs` is gone.
- **Leftovers from 6b:** keep `cleanupStaleObjectDirs` so leftover per-capture `.objects-*` folders from 6b runs are still removed.
- **Reference exports** (`src/reference/index.ts`) keep running against the repository's own objects, with no `GIT_OBJECT_DIRECTORY`. They only read (`rev-parse`, `ls-tree`, `read-tree` into a temp index, `checkout-index`). Reads don't freshen, but this must be **proven by test** (below), not assumed. If any call there turns out to write or freshen, give it the store treatment and report it.
- **Other git calls on the user's repository** (`resolveReference`, `rev-parse --show-toplevel` and the rest) are covered by the full-flow test below.

## 2. Leases, and when the store is deleted

**Size and age rule, checked after each export, in `disposeSnapshot`:**
- `snapshot.treeBytes` is the total size of the blobs in the captured tree, from `git ls-tree -r -l` (capture already lists the tree; add `-l`).
- **Cap:** `max(50 MB, 3 × treeBytes)` for the store's on-disk size (walk the store and sum file sizes).
- **Age:** a file `<objectRoot>/objects.created` (ISO time) is written when the store is first made. If the store is older than **7 days**, or larger than the cap, it is purged after export. The next capture rebuilds it.

**Safety: captures run concurrently, but a purge never happens under a running capture.** Use files under `<objectRoot>`:
- **Lease:** before its first git call, each capture creates `objects.leases/<pid>-<random>` (O_EXCL). `disposeSnapshot` removes it, after the export or the decision not to export. Every exit path removes it (`finally`).
- **Purge:**
  - create `objects.purge` with O_EXCL. If it already exists, another purge is running, so skip.
  - Then list `objects.leases/`. A lease is *live* unless its pid is dead (`process.kill(pid, 0)` fails with ESRCH) or it is older than 1 hour; dead or old leases are removed.
  - If no live lease remains, rename `objects` to `objects.trash-<random>` (atomic), remove `objects.created`, remove `objects.purge`, then delete the trash folder.
  - If a live lease exists, remove `objects.purge` and skip; the next export tries again.
- **Capture start:** after creating its lease, a capture checks for `objects.purge`. If it exists, the capture removes its lease, waits 100 ms and retries, for up to 30 s, then fails with a clear error.

This ordering (lease before check, marker before check) means a purge and a capture can never both proceed. Put the reasoning in a comment.

- **Stale markers:** an `objects.purge` older than 10 minutes is left over from a killed engine. A purge or capture that finds one removes it.
- **Trash folders:** `objects.trash-*` left behind by a killed engine are removed by `cleanupIncompleteExports` (or its sibling).

## 2b. Disk guards (added 2026-12-02)

Both run in `disposeSnapshot`, after the per-store size and age rule, and use the same purge protocol (marker, then lease check, then rename and delete). A store with a live lease is **never** purged by either guard.

- **Global budget across all project stores.**
  - Default **2 GB** total for every `<home>/snapshots/*/objects` store. The value is a named constant, overridable through an option for tests.
  - After an export, sum the stores' on-disk sizes. If the total is over budget, purge stores in least-recently-used order until the total is under budget, other projects first; this project's own store goes only if still over budget after all others.
  - "Recently used" comes from `objects.lastUsed`, a Riron-owned file whose mtime each capture updates (touching Riron's own files is fine). A store without one counts as oldest.
- **Low-disk floor.**
  - If free space on the volume holding the Riron home is below **5 GB** (`fs.statfs(home)`: `bavail × bsize`; Node 24 has `statfs`), purge this project's store after the export, under the same lease rules.
  - Add the warning `low disk space (N GB free): Riron's object store for this project was cleared; the next snapshot rebuilds it`. `diff` prints it, and `watch` logs it.
  - The floor is a named constant, overridable for tests.
- **One module:** put the size walking, the free-space reading, LRU selection and both guards in one module (for example `src/snapshot/store-guard.ts`). Task 6d will reuse the floor and the budget for exports.
- **Injection for tests:** the free-space function, the budget, the floor and store sizes (or a size function) can be injected, so tests don't need gigabytes of data.

## 3. Tests (Vitest; throwaway repos in temp dirs)

**Byte-identical, with timestamps.** Replace the 6b listing helper (`test/helpers/gitdir.ts`) with one that records, for **every file and folder** under the git common dir: the relative path, type, mode, size, `mtimeNs` (`statSync(path, { bigint: true })`), and sha256 for files. Ignore atime. Compare the full listing before and after. Use it for:
1. **A normal repository** with tracked, staged, unstaged and untracked changes:
   - capture, export and dispose;
   - then a second capture after a further change (so some objects already exist in the store, which used to trigger freshening);
   - then `exportReference(HEAD)`.

   Listing identical. Make the repository **loose** (objects not packed) for one variant and **packed** (`git gc`) for another; the packed variant is the one that touched the `.pack` file before.
2. **A linked worktree:** capture from the worktree; the common dir listing is identical.
3. **A `--shared` clone:** capture and export succeed with no alternates configured by Riron. The clone's git dir and the source repository's git dir are both identical.
4. **The full `diffProject` flow** on a fixture app (existing probe fixture helpers), reference HEAD: the repository's git common dir listing is identical before and after.
5. **Reference export never freshens:** a dedicated test, so the read-only claim is proven separately. In a packed repo and a loose repo, set every object's mtime to a fixed time in the past (`utimesSync`). Run `exportReference(HEAD)` and `resolveReference`. All mtimes are unchanged.

**Store:**

6. **Reuse:**
   - the first capture creates the store and `objects.created`;
   - a second capture of the same content writes no new object files (the file count is unchanged);
   - after one changed file, the count grows by that blob plus the changed trees only;
   - exports are byte-identical to the working tree in all cases (existing assertions).
7. **Purge:**
   - over the cap (use a small injected cap): purged after export, and the next capture rebuilds it and exports correctly;
   - `objects.created` older than 7 days (injected clock): purged;
   - under the cap and young: kept.
8. **Concurrency:**
   - two captures of the same project started at the same moment (two `captureSnapshot` calls in parallel, plus one test with two child processes) both succeed, both exports are correct, and the store has no partial or temp files left;
   - a purge requested while another capture holds a live lease is skipped and the store survives;
   - a capture that starts while `objects.purge` exists waits, then proceeds after the purge;
   - a stale lease (dead pid) doesn't block a purge.
9. **Leftovers:** a stale `objects.purge` (older than 10 minutes) and an `objects.trash-*` folder are removed; `.objects-*` folders from 6b are still removed.
9b. **Global budget** (injected sizes):
   - three project stores (A oldest, B, C newest) over budget after an export of C: A is purged first, then B only if still over; C is kept while others can free enough;
   - a store with a live lease is skipped even when it is the oldest;
   - when only C is left and still over budget, C is purged;
   - a store without `objects.lastUsed` goes first.
9c. **Low-disk floor** (injected free space):
   - 4 GB free: this project's store is purged after the export and the warning is returned;
   - 6 GB free: kept, no warning;
   - with a live lease from another capture: not purged, and the warning says so (`low disk space (N GB free): Riron's object store for this project is in use and was not cleared`); never claim a purge that didn't happen.

**Test hygiene (6b follow-up):**

10. Every existing test that calls `captureSnapshot` must also call `disposeSnapshot` and use a temp `tempRoot`/`objectRoot` it deletes. After a full `pnpm test`, no `.objects-*`, `objects.leases`, `objects.trash-*` or `objects/` store is left in the OS temp folder. Add a check that fails the run if one is (a Vitest `globalSetup` teardown is fine).

All 467 existing tests pass. Expectations may change only where they assert 6b's per-capture folder or alternates; list each one and why.

## 4. Measurements (report them)

On a generated repository of 5,000 files of about 4 KB (20 MB; the same shape as the PM's experiment: 50 folders × 100 files of random text), packed with `git gc`:
- capture time (`captureSnapshot` only) and capture plus export, for: the first capture (empty store); a second capture with no change; a third with one changed file;
- the store's on-disk size after the first capture and after the third;
- the same three timings on `~/projects/riron` (this repo). Read-only: capture it into a temp `RIRON_HOME`. This is safe now that capture never writes into its `.git`; confirm that with a whole-common-dir listing (timestamps included) before and after.

Three runs each; report median and max.

## Manual checks (the PM runs these)

Every "project untouched" check uses the full listing (paths, sizes, modes, sha256 and mtimes of every file and folder under the git common dir).

1. `~/riron-playground-express`, clean `a8ff27d`:
   - full listing; plant an uncommitted change and an untracked file;
   - `diff` twice, then a real Claude Code turn with `watch` running (settle and export);
   - full listing again, with **no** git command of my own in between;
   - identical, timestamps included. No leftover leases, purge markers or trash.
2. The same check on a packed copy of the playground (`git gc` in a throwaway copy).
3. Eval: rerun the corpus; outcomes and findings identical to the reference (`~/.riron/evals/20261202T010036Z-9a21163e`).
4. After the developer approves the 6b+6c commit, one clean corpus run on that commit becomes the single eval baseline, with a history table.

## Out of scope

Packing or `gc` inside Riron's store, sharing a store between projects, Windows paths, other secret patterns (backlog).

## Report back

Files changed, test counts, every changed existing expectation and why, the measurements, anything git did that surprised you, and deviations.
