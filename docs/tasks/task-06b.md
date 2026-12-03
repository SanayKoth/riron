# Task 6b: Snapshots never write into the user's repository; secret files never snapshotted; promptId

Read `CLAUDE.md` first. Its rules are hard requirements, especially "Riron must never modify the user's project", "Git is driven through the git CLI…" and "Snapshots are exported immediately after capture". Work in `packages/engine` only. No new dependencies.

## Why

1. **Objects.** `src/snapshot/capture.ts` runs `git add -A` and `write-tree` with a temporary index but the **repository's own object database**. So every capture (`diff`, `watch`, the `snapshot` CLI, the eval runner) writes unreferenced loose objects into the user's `.git/objects`: blobs of changed and untracked files, and trees. The code comment calls it a side effect by design. It is a write inside the user's repository, and it stops now. Found in the Task 6 manual check: 5 new loose objects in `~/riron-playground-express/.git/objects`, including an untracked settings file.
2. **Secrets.** A snapshot takes everything `.gitignore` doesn't exclude. A project whose `.env` isn't ignored, or is even committed, gets its real secrets copied into Riron's exports and run copies. Riron never *reads* `.env` for the app's environment (Task 3), but the file still lands on disk in Riron's folders and in the run copy the app can read.
3. **`promptId`.** The hooks reference lists `prompt_id` as a common input field (https://code.claude.com/docs/en/hooks). Task 6's delivery log never records it.

## 1. Objects go to a Riron-owned folder

**Mechanism.** Every git call that can write objects during capture, plus every call that reads the captured tree during export, runs with:
- `GIT_OBJECT_DIRECTORY=<riron object dir>`: new objects are written here only;
- `GIT_ALTERNATE_OBJECT_DIRECTORIES=<repository object dirs>`: existing objects are read from the repository, which is never written. This is:
  - `<git common dir>/objects`, from `git rev-parse --git-common-dir`, so linked worktrees work;
  - plus every path listed in `<git common dir>/objects/info/alternates`, if that file exists. With `GIT_OBJECT_DIRECTORY` overridden, git no longer follows the repository's own alternates file, so repositories cloned with `--shared` or `--reference` need it;
  - joined with `path.delimiter`.

**`src/git/run.ts`:**
- `RunGitOptions` gains `objectDir?: string` and `alternateObjectDirs?: string[]`, which set the two variables for that call only.
- Add `GIT_OBJECT_DIRECTORY` and `GIT_ALTERNATE_OBJECT_DIRECTORIES` to `INHERITED_GIT_VARS`, so values inherited from the parent environment are always removed.
- Every call still goes through `runGit`, as today.

**Where the object dir lives and how long:**
- `captureSnapshot` creates a fresh folder `<objectRoot>/.objects-<random>` with mode `0o700`, writes into it, and returns its path as `snapshot.objectDir`, together with the alternates it used.
- **`objectRoot`** is a new option. Every engine caller passes `<home>/snapshots/<projectFolder>`, which is Riron-owned: the `diff` CLI and `diffProject`, `watch`, the `snapshot` CLI and the eval runner. The default, for library use and tests, is the `tempRoot` option, then the OS temp folder.
- **`exportSnapshot`** reads the tree using `snapshot.objectDir` plus the alternates.
- **`disposeSnapshot(snapshot)`** (new, exported) removes the object dir. Every caller calls it in `finally`, right after exporting, or right after deciding not to (export already present). Nothing keeps a tree id around afterwards (CLAUDE.md).
- **Cleanup:** `cleanupIncompleteExports` (or a sibling called in the same places) also removes `.objects-*` folders older than 1 hour, left behind by a killed engine.
- **Docs in code:** update the `captureSnapshot` doc comment. Remove the "side effect, by design" note and say no objects are written into the repository.

**Reference exports** (`src/reference/index.ts`) read the reference commit from the repository's objects only. That is a read. Check that no call there writes objects; if one can, give it the same treatment.

**Don't change** what goes into a snapshot (apart from §2), how the temp index works, or the export folder layout.

## 2. Secret files never enter a snapshot

**One list, one module:** `src/snapshot/secrets.ts`.
- `isSecretPath(relPath)` is true for any path segment, at any depth, named `.env` or starting with `.env.`, case-insensitive, **except** the allowed template names.
- The allowed template names are `.env.example`, `.env.sample` and `.env.template`. They come from the same constant the run harness uses for fake values (`FAKE_ENV_FILES` in `src/run/env.ts`). Move that constant into `secrets.ts` and import it in `env.ts`, so there's one list. (`.env.template` is allowed, as decided by the developer.)
- The pathspecs used by capture and the paths removed at export come from this module only.

**Capture:**
- The secret files are never hashed. Their content must never be written to any object, including Riron's object dir.
- Add with exclude pathspecs: `git add -A -- . ':(exclude,glob,icase)**/.env' ':(exclude,glob,icase)**/.env.*'` (plus today's excluded nested repos). Then add the allowed templates back with a second `git add -A -- ':(glob,icase)**/.env.example' …`.
- Check that `**/` also matches the repository root with git's glob magic. Test it either way.
- After `write-tree`, assert with `isSecretPath` over the `ls-tree` listing that no secret path is in the tree. If one is, throw; never export it.

**Export of the reference commit and of a snapshot.** A committed `.env` is in the reference tree. After `read-tree` into the temp index, remove secret paths from the temp index before `checkout-index`. Use `git update-index --force-remove -z --stdin` with the paths from `isSecretPath`, through `runGit`.

**Report it.** When files are left out, add a warning, for example `secret file not snapshotted: .env (and N more)`. List the paths, never their contents. `diff` already prints warnings.

**Run copies.** A run copy is the export plus cloned `node_modules`, so it inherits this. Add an assertion test anyway: no secret path exists in a run copy (outside `node_modules`).

## 3. Record `promptId`

`src/server/events.ts` reads `prompt_id` into the normalized event as `promptId`, when it is a non-empty string. `watch` passes it to `collectPromptContext`, so Path B delivery lines carry `promptId`. Nothing else changes.

## Required tests (Vitest; throwaway repos in temp dirs)

**Objects:**
1. **Byte-identical repository.**
   - In a throwaway repo, hash every file under the git common dir (path plus sha256, sorted), with tracked, staged, unstaged and untracked changes present.
   - Run capture, export, dispose, and also `exportReference`.
   - Hash again: the listings are identical, so no file in `.git/` was added, removed or changed, `objects/` included.
2. **Same with a linked worktree.** Capture from the worktree; hash the common dir before and after.
3. **Same with a repo cloned using `--shared`**, so `objects/info/alternates` is set. Capture and export succeed (the alternates chain is followed) and the clone's `.git` stays byte-identical.
4. **Lifecycle and environment.**
   - The object dir exists after capture, holds the new objects, is gone after `disposeSnapshot`, and is gone when export throws.
   - A stale `.objects-*` folder older than 1 hour is removed; a fresh one is kept.
   - Inherited `GIT_OBJECT_DIRECTORY` and `GIT_ALTERNATE_OBJECT_DIRECTORIES` in `process.env` are ignored (`buildGitEnv` test).
5. **Existing snapshot tests pass unchanged**: same tree ids for the same content, exports byte-identical to the working tree. If an existing expectation must change, stop and report.

**Secrets:**

6. **Un-ignored `.env` in a throwaway repo.**
   - Set up `.env` (`STRIPE_KEY=sk_live_REALSECRET`), `.env.local`, `config/.env.production` and `.ENV` on a case-sensitive check if possible, plus `.env.example` (`STRIPE_KEY=`). There is no `.gitignore` entry for any of them.
   - After capture and export: no secret file in the export; `.env.example` present.
   - The string `REALSECRET` appears in no file of the export, and in no object in Riron's object dir (`git cat-file --batch-all-objects --batch` with that object dir). Do this before dispose.
   - A warning lists the left-out paths.
7. **Committed `.env`.** `.env` committed at HEAD: absent from `exportReference` and from the snapshot export. Neither tree listing given to `checkout-index` contains it.
8. **Run copy and app environment.**
   - Start a fixture app from that export (existing run-harness helpers) that prints its environment and checks `fs.existsSync('.env')`.
   - The app sees `STRIPE_KEY` only as the fake from `.env.example`, never `sk_live_REALSECRET`. No `.env` exists in the run copy.
9. **`isSecretPath` unit tests:**
   - true: `.env`, `.ENV`, `.env.local`, `.env.production`, `a/b/.env`, `.env.example.bak`;
   - false: `.env.example`, `.env.sample`, `.env.template`, `x.env`, `env`, `.envrc`, `config/env.js`;
   - `FAKE_ENV_FILES` is imported from `secrets.ts`.

**promptId:**

10. A UserPromptSubmit event with `prompt_id` gives `promptId` on the event, and the Path B delivery line carries it. Without it, the field is absent.

All 446 existing tests pass.

## Manual checks (the PM runs these)

**From now on, every manual "project untouched" check includes `.git/objects/`**: a sorted path-plus-sha256 listing of the whole git common dir, before and after.

1. `~/riron-playground-express` (clean `a8ff27d`):
   - hash the whole `.git`;
   - plant an uncommitted change and an untracked file, then run `diff` twice and `watch` with a real Claude Code turn;
   - `.git` is byte-identical apart from what my own git commands touch. Run no `git status` between the two listings; if one is unavoidable, use `GIT_OPTIONAL_LOCKS=0`.
   - No `.objects-*` folder is left in `~/.riron/snapshots/`.
2. **Secrets end to end**, in a throwaway copy of the playground (never the playground itself):
   - remove `.env` from `.gitignore` and put a fake-live key in `.env`;
   - `diff` warns, and the export and run copy hold no `.env`;
   - the app's `/env` shows the `.env.example` fake.
3. Search `~/.riron` for leftover secret files from before this task (`find ~/.riron -name '.env' -o -name '.env.*'`, excluding the allowed templates). Report them to the developer before deleting anything.
4. **Eval:** rerun the corpus; outcomes and findings identical to the eval baseline. After the 6b commit, this rerun becomes the single eval baseline.

## Out of scope

Other secret patterns (keys, `*.pem`, `credentials.json` and so on; possible later), content scanning, Windows paths, changing what is captured apart from §2, `gc` of old exports.

## Decision (developer)

- **`.env.template`: decided 2026-12-01.** It stays allowed alongside `.env.example` and `.env.sample`, as one list in `secrets.ts` that the run harness also uses for fake values.

## Report back

Files changed, test counts, how the alternates were set (common dir, alternates file), any git behaviour that surprised you (for example glob or icase pathspecs), and deviations.
