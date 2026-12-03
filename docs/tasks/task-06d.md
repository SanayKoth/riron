# Task 6d: Retention for exports and eval results

Read `CLAUDE.md` first. Its rules are hard requirements. Work in `packages/engine` only. No new dependencies. Builds on Tasks 6b and 6c (committed `e3da626`), and reuses 6c's lease pattern and `src/snapshot/store-guard.ts`.

## Why

Nothing removes complete exports today. Snapshot and reference exports share `<home>/snapshots/<projectFolder>/<treeId>/` (named by tree id), and the only cleanup is `cleanupIncompleteExports`, which removes incomplete ones. Each export is a full copy of the working tree minus ignored files, so a 20 MB project with 50 agent turns a day adds about 1 GB a day. `<home>/evals/` has no retention either: every result folder and every old dependency cache stays. Inspections already keep the newest 20 (`applyRetention`, `src/probe/report.ts`).

Decided by the developer (2026-12-02): keep the newest **10** exports per project, or stay under **1 GB** of exports per project, whichever keeps fewer. Always keep in-use exports, the newest snapshot export and the current reference export. Budgets stay separate: 6c's 2 GB global budget covers object stores only.

## 1. Export retention (`src/snapshot/export-retention.ts`, new)

**Constants** (named and exported, overridable through options in tests): `KEEP_EXPORTS = 10`, `MAX_EXPORT_BYTES_PER_PROJECT = 1 GiB`. The low-disk floor is the one from `store-guard.ts`, not a second constant.

**Which folders count.** Only complete export folders directly under `<home>/snapshots/<projectFolder>/`: 40-hex names (and 64-hex for SHA-256 repositories), not `.riron-incomplete`. Never `objects`, `objects.*`, `.objects-*`, `exports.*` or anything else.

**"Last used"** is the export folder's own mtime. Riron touches it (`utimes` on the folder, Riron-owned) whenever an export is created or reused: as the new version or the reference in `diffProject`, as a run source, or by the `snapshot` CLI and `watch` when the tree was already exported. Never touch files inside an export: run copies are cloned from it.

**Protected** (never deleted by count, size or the disk floor):
- exports with a live lease (below);
- the newest snapshot export and the current reference export, recorded in `<home>/snapshots/<projectFolder>/exports.state.json` as `{ latestSnapshot, latestReference }` (tree ids). It is written atomically (temp file plus rename) by the snapshot export path and by `exportReference`. Computing HEAD's tree is not needed: the last reference exported is "current".

**Rule, applied after each export** (in the same places `disposeSnapshot` runs, and at the end of `exportReference`):
1. Take the protected exports first.
2. Walk the other exports newest first by last use. Keep one while the kept count is below `KEEP_EXPORTS` and the kept total size plus this export is at most `MAX_EXPORT_BYTES_PER_PROJECT`. Stop at the first one that doesn't fit. Strict recency: never skip to an older, smaller export.
3. Delete the rest.
4. Protected exports count toward the totals. If the protected ones alone exceed a limit, keep them and delete all others.

**Low-disk floor.** If free space is below the 6c floor (5 GB), keep only the protected exports and return the warning `low disk space (N GB free): kept only the exports in use and the newest snapshot and reference for this project`. If nothing could be removed, say so instead; never claim a removal that didn't happen.

**Deleting safely.** Use 6c's pattern, per project:
- **User side** (`acquireExport`, exactly like `acquireStore` in `src/snapshot/store.ts`):
  1. Create the lease `<projectFolder>/exports.leases/<treeId>.<pid>-<random>` (O_EXCL).
  2. **Then** check for `<projectFolder>/exports.purge`. If it exists and is fresh (10 minutes or younger), remove the lease, wait 100 ms and retry from step 1, for up to 30 s; then fail with a clear error (for example `Riron is clearing old exports for this project (waited 30 s); try again`). A stale marker is removed, and the user proceeds.
  3. Only now check whether the export exists, and create it if not.

  The user removes its lease when done (`finally`).
  - `diffProject` leases both exports for the whole inspection, since the runs clone from them.
  - The `run` CLI leases its export while running.
  - `watch` and the `snapshot` CLI lease only while exporting.
- **Retention side:**
  1. Create `<projectFolder>/exports.purge` (O_EXCL; skip the whole run if a fresh one exists; remove one older than 10 minutes and retry once).
  2. **Then** list the live leases (dead pid or older than 1 hour means not live; such a lease is removed).
  3. Rename every export to be deleted that has no live lease to `exports.trash-<random>`.
  4. Remove the marker, then delete the trash.
- **Why both sides are needed, as a code comment like 6c's.** Each side writes its own file before reading the other side's file: the user writes its lease, then reads the marker; retention writes the marker, then reads the leases. So at least one of them sees the other:
  - if the user's marker check came before retention created the marker, retention's lease listing (which comes later) sees the lease and keeps that export;
  - if retention's marker already existed when the user checked, the user backs off and only proceeds after retention has finished. It then finds the export either still there (reuse it) or gone (re-create it, as today).

  A lease alone (without the user checking the marker) isn't enough: retention can list the leases, find none, and then rename the export, while a user creates its lease and confirms the export exists in the gap between the two. That user would then lose its export mid-inspection.
- **Leftovers:** `cleanupIncompleteExports` (or a sibling) also removes `exports.trash-*` and stale `exports.purge` markers.
- **Shared code:** if the lease and marker helpers in `store.ts` can be shared between the object store and exports without changing 6c's behaviour, share them; otherwise keep the two separate, and say which in the report. 6c's tests must still pass unchanged.

**Report.** Return `{ removed, warnings }`. `diff` adds warnings to `report.warnings`; `watch` logs them. A removal itself isn't a warning.

## 2. Eval result retention (`src/eval/retention.ts`, new)

- **Result folders.** After each `pnpm run eval`, keep the newest **20** result folders under `<home>/evals/` (by their `YYYYMMDDTHHMMSSZ-hex` name; `deps/` is not a result folder). Never delete a folder named in `<home>/evals/pinned.txt` (one folder name per line, `#` comments allowed).
- **Pin script.** `pnpm run eval:pin <folder>` appends a name to `pinned.txt` after checking the folder exists; `--remove` takes it out. Written atomically.
- **Dependency cache.** Keep only the `deps/<app>-<hash>` folders that match each corpus app's current lockfile hash, and leave `.tmp-*` folders being built alone. Delete the others.
- **Report.** The eval CLI prints what it removed in one line.

## 3. Tests (Vitest; temp homes; injected clocks, sizes and free space)

Export retention:
1. **By count:** 14 exports of tiny size, all unleased, with distinct last-use times.
   - No protected exports: exactly the newest 10 are kept.
   - With the protected snapshot and reference among the oldest: those 2 plus the newest 8 others are kept (10 in total; protected exports count toward the 10).
2. **By size (injected size function, `MAX_EXPORT_BYTES_PER_PROJECT` overridden to 100 units):** exports of 40, 40, 40, 10 units, newest first, none protected. Only the newest two are kept (80), and the 10-unit one after the gap is deleted (strict recency). The developer asked for this test with an injected size.
3. **Protected over the limit:** the protected exports alone exceed the size cap. They are kept, and all others are deleted.
4. **Leases:**
   - a leased export older than the cut is kept;
   - a lease with a dead pid doesn't protect;
   - a retention run while `exports.purge` is fresh is skipped;
   - a user that leases, then checks, never loses its export, in a test that runs retention concurrently with a `diffProject`-style lease, check, clone sequence (two parallel tasks, many iterations).
4b. **Deterministic interleaving (required; not only a random race).** Retention takes an injected hook that pauses it right after step 2 (lease listing) and before step 3 (rename). With retention paused:
   - **Case A (user arrives in the gap):** with retention paused after listing no lease for export X, a user calls `acquireExport(X)`. The user must see the fresh marker and wait, not proceed. Resume retention; it renames and deletes X, then removes the marker. The user's retry then proceeds, finds X missing, re-creates it, and its clone or read of X succeeds. Assert the user was blocked while retention was paused (the user's promise hasn't resolved; poll it), and that X exists with correct contents when the user gets it.
   - **Case B (user first):** a user holds a lease on X before retention starts. Pause retention after its listing; the listing includes the user's lease. Resume: X is kept (not renamed), and the user's export is intact.
   - **Case C (marker before the user's lease):** retention has created its marker but not yet listed. A user creates its lease, sees the marker, releases and waits. Retention lists (no live lease from that user, because it released), deletes X, finishes. The user retries, re-creates X and proceeds.
   - In every case: **never a deleted or renamed export while a live lease on it exists.** Assert it at each step by checking that, whenever a live lease for X is on disk, X exists and isn't in trash.
   - The same hook mechanism is used to check that a 30 s wait ends in the clear error (use an injected clock or a short timeout; don't really wait 30 s).
5. **Disk floor (injected free space):** 4 GB free keeps only the protected and leased exports, with a warning; 6 GB free applies the normal rule, with no warning.
6. **Last use:** reusing an existing export updates its folder mtime and never changes any file inside it (compare a full listing of the export's files).
7. **Only export folders are touched:** `objects/`, `objects.*`, `.objects-*`, `exports.state.json`, `exports.leases/` and an unrelated file in the project folder survive retention.
8. **Leftovers:** `exports.trash-*` and stale `exports.purge` markers are removed.

Eval retention:

9. **Result folders:** 25 folders are cut to 20; a pinned old one survives; `deps/` is untouched.
10. **Dependency cache:** stale hashes are removed; the current lockfile's folder and `.tmp-*` folders survive.
11. **Pin script:** add, remove, a missing folder is refused, and comments are preserved.

General:

12. The 6c listing check: a full `diffProject` flow with retention removing exports leaves the repository's git common dir identical (timestamps included).
13. All 506 existing tests pass. Expectations may change only where a test counted folders in a project's snapshot folder; list each one.

## Manual checks (the PM runs these)

1. **`~/riron-playground-express`:**
   - full `.git` listing;
   - 12 `diff` runs, each after a different uncommitted change, so at least 12 distinct exports exist;
   - meanwhile, start one more `diff` in parallel at least once;
   - the project folder ends with at most 10 exports, including the newest snapshot and the current reference;
   - the parallel inspection completes normally;
   - `.git` listing identical;
   - finally, restore the playground's working tree.
2. **Eval:** run the corpus. Per case identical to the eval baseline (`e3da626`, `20261203T031327Z-93f08f5e`). Pin the baseline folder with `eval:pin` and check it survives retention.

## Out of scope

Inspection retention (already 20), a combined disk budget, a UI for disk use (Milestone 2 dashboard), Windows paths.

## Report back

Files changed, test counts, every changed existing expectation and why, anything surprising, and deviations.

## Revision 1 (2026-12-03, after the PM's verification)

1. **Lease heartbeat (requested by the developer if the 1-hour lease age can't be guaranteed; it can't).**
   - **Why the limit can't be guaranteed:** `listLiveLeases` drops a lease older than `LEASE_MAX_AGE_MS` (1 hour) even when its pid is alive. `diffProject` holds its export leases for the whole inspection, and the `run` CLI for its whole session. With defaults an inspection is bounded at about 30 minutes (3 sequential runs, each capped by `maxRunMs` = 10 minutes), but recipe validation accepts any positive `startTimeoutMs` and `maxRunMs` (`src/run/recipe.ts`), so one run alone can exceed an hour, and Task 7 may add dependency installs.
   - **Fix:** a small helper (for example `startLeaseHeartbeat(leasePaths, { intervalMs })` in `export-retention.ts`) refreshes the mtime of the given lease files every **5 minutes** (named constant `LEASE_HEARTBEAT_MS`, at most a quarter of `LEASE_MAX_AGE_MS`, overridable in tests) until it is stopped. The timer is `unref`'d so it never keeps the process alive.
   - **Where:** `diffProject` starts it as soon as it holds its export leases and stops it in the same `finally` that releases them; the `run` CLI likewise for its export lease.
   - **Errors:** a lease file that can't be touched (for example it's gone) is logged once, never thrown.
   - "Before each run" alone is not enough, because a single run has no upper bound.
2. **`cleanupIncompleteExports` must respect leases** (pre-existing race, found by the 6d subagent). Today it deletes any export folder that still contains `.riron-incomplete`, even while another process is building that export. Every export is now built under a lease (`useExport` leases before creating), so skip an incomplete export whose tree id has a live lease (`listLiveLeases` on `exports.leases`). Remove it only when no live lease exists.

Tests for Revision 1:
- **Heartbeat (injected interval and clock, no real hour):** a lease kept alive by the heartbeat is still live when retention runs with the clock 2 hours later, and its export is kept. The same lease without a heartbeat is not live, and the export can be removed. Stopping the heartbeat stops the refreshes. A missing lease file doesn't throw.
- **`diffProject` and the `run` CLI** start and stop the heartbeat (a spy or a short injected interval); no timer is left running after they return (the test process exits normally).
- **Incomplete export:**
  - with a live lease on its tree id it is not removed by `cleanupIncompleteExports`;
  - with a dead-pid or old lease, or none, it is removed;
  - a parallel `useExport` building a slow export (injected delay) while another process runs the cleanup ends with a complete, correct export.
- All 535 existing tests pass unchanged.

## Revision 2 (2026-12-03, found by the developer)

**Race (pre-existing since Task 4, confirmed by the PM).** `exportSnapshot` builds in place: it creates `destDir`, writes `.riron-incomplete` into it, runs `checkout-index` into it, and removes the marker last (`src/snapshot/export.ts`). `useExport` decides on `existsSync(exportDir)` alone, and both the snapshot and the reference path go through it. So while process A builds export X, process B's `useExport(X)` sees the folder, skips creating it, and clones a partial tree. The result is a spurious `new-version-fails-to-start` or `could-not-verify`. Two parallel inspections of one project nearly always share the reference tree.

**Fix: build in a temp folder, then rename atomically.**
1. Under its lease, `useExport` (used by both the snapshot and the reference path) builds into `<projectDir>/.export-tmp-<treeId>-<random>` (same folder, so the rename is atomic), then renames it to `<projectDir>/<treeId>`. The tree id in the temp name lets cleanup find its lease.
2. If the rename fails because the target exists (`EEXIST` or `ENOTEMPTY`), delete the temp folder and use the existing export: an export under its final name is complete by construction.
3. **"Exists" means complete.** A folder under the final name that still contains `.riron-incomplete` (left by older code) counts as missing. Remove it if no live lease other than the caller's own holds that tree id, then rebuild. If another live lease holds it, wait (poll, up to the same 30 s) for it to disappear or complete, then decide again; never clone it.
4. `exportSnapshot` itself is unchanged in what it writes. It just receives the temp folder as its destination. The rename is the step that publishes the export.
5. `cleanupIncompleteExports` also removes `.export-tmp-*` folders that are older than 1 hour and have no live lease on their tree id.
6. Retention and `listExports` keep ignoring everything that isn't a 40- or 64-hex name, so temp folders are never counted or deleted by retention.

**Nit:** `RIRON_LEASE_HEARTBEAT_MS` gets a floor of **1,000 ms**. Smaller or invalid values use 1,000 ms or the default respectively; document which in the comment.

**Tests for Revision 2:**
- Two parallel `useExport(X)` calls, each with a slow create (injected delay, for example 150 ms, plus a hook that records every listing of the final folder): both return the same complete export (identical file listing and contents, no `.riron-incomplete`). At no point does either caller see `<treeId>` without being complete: assert on every observation. Exactly one temp folder is renamed; the other is deleted.
- The same for two parallel `exportReference` calls of one revision.
- A leftover `<treeId>` folder containing `.riron-incomplete` with no live lease is rebuilt, not used. The result is complete and the marker is gone.
- A leftover `.export-tmp-*` older than 1 hour without a live lease is removed by `cleanupIncompleteExports`. A fresh one, or one with a live lease, is kept.
- The heartbeat floor: `RIRON_LEASE_HEARTBEAT_MS=10` gives 1,000 ms.
- All 543 existing tests pass unchanged.
