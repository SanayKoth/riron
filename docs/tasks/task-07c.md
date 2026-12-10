# Task 7c: Restart after a crash; no knock-on findings

Read `CLAUDE.md` first. Its rules are hard requirements. Work in `packages/engine`. No new dependencies. Write full test output to files, and read only the summaries and the failing tests. Do not run the eval corpus; the PM runs it.

**Status: decisions settled by the developer on 2026-12-09 (§2 option A; success criteria in §5).**

## Goal

Suspected precision is the KPI that matters most. When the new version's app ends during probing, every later probe is reported today as a separate `new-failure` (`app-ended`). One bug becomes up to 7 findings. This noise hits hardest the projects with no tests, which depend on probes alone. In the v0 `--no-checks` run of the v1 corpus (`20261207T003126Z-75734bb2`), `ts-utils/bug-renamed-status-property` alone gave 6 invalid findings, which put probe-only precision at 17/23.

After this task, a crash is reported once, and the remaining probes still run against a restarted app, so a second, independent bug after the crash is still found.

## 1. Behaviour

1. **The crashing probe.** It is the probe whose observation has `appEnded: true`. Its verdict and finding are unchanged (today: `new-failure`, for example `connection (UND_ERR_SOCKET)`).
2. **Restart and continue.** When the **new** version's app ends during probing and probes remain, Riron:
   - stops what is left of that run;
   - starts the new version again in a **fresh run copy** of the same export, with `startApp` under the same recipe limits (`startTimeoutMs`, `maxRunMs` and the memory limit apply to each start);
   - runs the remaining probes in order, with the same fixed paths from `reference-a`.
3. **Cap.** At most **2 restarts per inspection** (on the new side; see §2 for the reference side).
   - If the app ends again and the cap is reached, or a restart fails to become ready, every remaining probe gets the verdict **`not-run`**, with the reason `app ended` (or `restart failed: <start status>`).
   - `not-run` is **never a finding**. It is listed in the report with the reason, and it counts as neither `same` nor a difference.
4. **A crash after a restart** is a new crashing probe. It is reported as a finding (it may be a second bug), and the cap decides whether another restart happens.
5. **Bin probes** run after a restart like the others. Today they are also marked `app-ended`, because `runProbes` stops at the first crash.
6. **Interruption** (`signal` aborted) is unchanged: the remaining probes get `app-ended` with "the run was interrupted", and no restart happens.

## 2. State after a restart (decided: restart the reference too)

The reference runs (`reference-a`, `reference-b`) ran every probe in one process, so the later probes saw the state left by the earlier ones. For example, a `POST` created a record that a later `DELETE` or `GET` reads. A restarted new app starts from the seed state. Comparing it with the uninterrupted reference would show differences caused only by the restart.

**Decision A:**
1. When the new side restarts before probe *k*, Riron also starts a **fresh reference app** (a fresh run copy of the reference export) and runs probes *k…n* on it. The runs are named `reference-restart-1`, then `-2`. The new side's probes after the restart are compared with this run, not with `reference-a`.
2. **Noise classification** still comes from the `reference-a` / `reference-b` pair, per probe.
3. **The cap.** The fresh reference's start counts toward the **same cap of 2 restarts per inspection**: one restart point is the new-side start plus its reference start, and there are at most 2 such points. It uses the **same awake-time limits** (`startTimeoutMs`, `maxRunMs`, memory limit; the awake timer from Task 7).
4. **Identical requests.** Post-restart probes with bound parameters (ids bound from `reference-a`'s earlier observations, sent as fixed paths) keep **exactly the same bound values on both sides**, so the restarted new app and the fresh reference get byte-identical requests. If a bound id no longer exists after the restart (for example, it was created by a `POST` before the restart point), both sides see that equally (for example, 404 on both). The comparison is then `same`, never a finding.
5. If the reference restart fails to become ready, the remaining probes are `not-run` ("reference restart failed: <start status>"), with no finding.

## 3. Where it fits

- `src/probe/run.ts` `runProbes`: today it marks every probe after the first crash `app-ended`. It stops at the crashing probe instead, and returns the index of the next probe (or a `crashedAt` field), so the caller can restart.
- `src/probe/differential.ts` `execute('new', …)`: loop over start, probe, crash, restart up to the cap. Record each start (`starts: StartRecord[]`) and each segment's timing. Start the reference restart run at the same index (§2), with the same fixed paths and bound values.
- `src/probe/compare.ts`: a new verdict `not-run` in `Verdict` and `VERDICTS`. It is never a finding; `buildFindings` skips it. Probes after a restart are compared with the reference restart run.
- `src/probe/report.ts` and the CLI: show the restart ("the new version's app ended during `GET /chunk`; restarted (1 of 2); 5 more probes ran"), and list `not-run` probes with their reason.
- Eval scoring: `not-run` needs no new rule (it is not a finding). Confirm that the scorer and `results.json` handle the new verdict and the extra start records.

## 4. Tests (Vitest; fixture apps in temp directories)

1. **A crash is reported once.** A fixture app that crashes on `GET /boom`, with 4 probes after it: exactly 1 finding (`GET /boom`). The other 4 are compared after a restart and are `same`. The report says the app restarted once.
2. **A second, independent bug after a crash is still found.** A fixture whose new version crashes on `GET /boom` and also returns a wrong body on a later `GET /items`: 2 findings, `GET /boom` (`new-failure`) and `GET /items` (`changed` or `new-failure`, as compared today).
3. **The cap.** A fixture where every second probe crashes the new version gives 3 crash findings (the first plus one after each of the 2 restarts). Every remaining probe is then `not-run`, with no finding.
4. **The restart fails.** The new version crashes, and its second start fails (for example, a marker file in the run copy is not enough, because each copy is fresh; use an env-driven fixture or a start counter outside the copy, in the test's temp dir). The remaining probes are `not-run` ("restart failed: …"), with no finding.
5. **State.** A fixture where `POST /items` adds an item and a later `GET /items` lists it, and the new version crashes on a probe between them. After the restart, `GET /items` matches the reference restart run (`same`), not a false difference against `reference-a`.
6. **A bound id that no longer exists after the restart.** A fixture where `POST /items` creates `item-9`, a later `GET /items/:id` is bound to `item-9` from `reference-a`, and the new version crashes on a probe between them. After the restart, both the new app and the fresh reference get the identical request `GET /items/item-9`, and both answer 404. The verdict is `same`, with no finding. The test asserts that both sides received the same path.
7. **Bin probes run after a restart.**
8. **Interruption during the restart** leaves no app process or run copy behind (the global setup checks temp leftovers).
9. **Timing and the cap:** a restarted run's start and probe times are recorded, for both the new side and the fresh reference; `maxRunMs` applies to each start; at most 2 restart points (each a new start plus a reference start).

All 738 existing tests pass. List any expectation that asserted `app-ended` knock-ons, and why it changed.

## 5. Evaluation (the PM runs it, under `caffeinate -i`)

Run v0 `--no-checks` once and v1 twice, and compare per case with the v1 baseline at `8aa1778`.

**Success (all must hold, or every exception is explained):**
- **Probe-only precision (v0 `--no-checks`) rises from 17/23 to 100 %, with no invalid finding**, or every remaining invalid finding is explained. Numerically that is 15/15: the 6 invalid knock-ons go, and the accepted exception below removes 2 valid ones. "23/23" in the first draft was the PM's arithmetic slip. Probe-only recall stays 13/27.
- `ts-utils/bug-renamed-status-property` gives **1 finding** with checks off (`GET /chunk`), and its other probes are compared after the restart.
- **v0 `--no-checks`: every case unchanged per case** (outcome, findings, probe verdicts) **except one accepted exception**. `todo-api/bug-post-unhandled-rejection` goes from 3 findings to 1 and stays `caught`. Its two knock-on verdicts (`DELETE` and `PATCH /todos/:id`) become the post-restart comparison (expected `same`).
- **With checks (v1, run twice): results unchanged per case** against the baseline `20261207T015439Z-945a9b4d` (outcomes, findings, check verdicts). The probe shadow runs of the two crash cases may show the same reduction, but they are not scored.
- 0/30 false positives on clean cases, both ways.
- Every per-case change is explained.

## Out of scope

- A restart when a **reference** app ends during probing (a pre-existing crash). Today the later probes are `app-ended` on both sides and compare as the same. Unchanged (confirmed out of scope by the developer, 2026-12-09).
- Hang handling (a probe timeout without the app ending) is unchanged.
