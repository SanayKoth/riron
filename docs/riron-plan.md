# Riron: Product, Method and Build Plan

Nov 14, 2026 · @Sanay Kothalkar

Riron is a free VS Code extension whose companion, Rin, catches the mistakes AI coding agents make, hands each one back to the agent, and checks that the fix actually works. This plan locks the product, the catching method, the stack and the KPIs before development starts.

## Decisions at a glance

Every row below is decided unless marked open. Later sections give the reasoning.

| Area | Decision |
| --- | --- |
| Goal | 100,000 downloads within 24 months of launch. Free, no revenue target |
| Character | Rin, Riron's companion: a white pixel blob with a floating halo and a checkered pixel motif |
| First agent | Claude Code. Cursor is the second integration, after launch |
| Platforms | Mac, Windows and Linux through the extension. Built and tested on macOS first |
| Editor integration | A VS Code extension (TypeScript), published on the VS Code Marketplace and on Open VSX for Cursor and Windsurf. A standalone Mac app with floating Rin comes later |
| Companion and inbox UI | TypeScript with React in a VS Code webview: Rin's panel in the sidebar, plus a halo in the status bar. Rin is drawn on a canvas |
| Inspection engine | TypeScript on Node, run as a separate background process that the extension starts and supervises |
| Dashboard | TypeScript with React, opened as an editor tab (a webview) inside VS Code |
| Storage | SQLite on the user's machine |
| Catching method | Intent-targeted differential probing with an independent confirmation gate |
| Oracle rule | The model never writes expected values. A trusted reference version of the app, runtime signals and existing tests decide what is correct |
| When inspection runs | After the agent stops and the files settle. Every result is tied to the exact snapshot it tested |
| Language support | Built to extend to any language through stack adapters. Milestone 1 supports Node/TypeScript web apps only; Python follows before beta |
| Models | Hosted by default through a Riron relay with a free weekly allowance; a local model or the user's own key for unlimited use; one provider-agnostic gateway |
| Delegation | The user's own Claude Code picks up accepted findings, through a local tool Riron provides or as context on the next prompt. Riron never runs Claude Code on the user's behalf. Copy-to-clipboard is the fallback |
| Data | Local-first. Only code excerpts for AI inspections leave the machine, to the relay or to the provider the user chose |
| Reference version | The last clean snapshot. It is held while a confirmed finding is open, so a broken version never becomes trusted |
| Trust model | Three isolation layers: source, process and operating system. Runtime checks run only in projects the user marks as trusted |
| First milestone | A headless core verification prototype, proven on Node/TypeScript web apps and judged by 3 to 5 testers before the extension's interface is built |
| Accounts | None at launch. An anonymous install token covers the AI allowance; accounts come later with a web dashboard |

## Vision, goal and principles

The product promise is narrow on purpose: when your agent says it is done, Riron checks whether that is true, and tells you only when it has proof. The goal is 100,000 downloads in two years, measured alongside 30-day retention and verified catches per user.

The principles below are ranked. When two conflict, the higher one wins.

1. **Never cry wolf.** A finding without executable evidence is labelled suspected and never counts toward headline numbers.
2. **The agent stays in charge of the code.** Riron never edits source code; its only change to a project is the hook configuration the user approves. It inspects copies and hands work back.
3. **Quiet by default.** The halo signals; the blob never pops up or plays sound unless the user turns that on.
4. **Local-first and light.** All inspection runs on the user's machine. Idle footprint stays small enough to forget it is running.
5. **Any language that runs.** Checks work through the process boundary (commands, HTTP, a browser), not per-language analyzers.
6. **Deterministic before AI.** Build tools, tests and scanners run first. Models are used only where judgment is unavoidable, and every result is cached.

## Audience and positioning

The launch audience is solo developers and hobbyists who already run Claude Code in VS Code, Cursor or Windsurf. They feel the supervision burden daily and can judge whether a finding is real.

- **In scope:** independent developers, students, solo founders, and technically curious vibe coders working in VS Code, Cursor or Windsurf.
- **Out of scope for launch:** browser-only builders (Riron cannot see their work), terminal-only users who never open an editor (covered later by the Mac app), and enterprise teams.
- **Positioning line:** your agents' guardian angel. The halo carries it visually.
- **Against competitors:** agent monitors tell you that an agent stopped. Riron tells you whether what it did actually works, with evidence, sends the problem back, and keeps rechecking every behaviour that ever broke. That growing project memory is the advantage a built-in checker would take longest to copy.

## Product breakdown

The product has four surfaces: Rin's panel in the editor, the inbox inside it, the dashboard tab, and a first-run setup. The character is the hook; verified findings are the reason people keep it installed.

### The companion

- **Where Rin lives:** a Riron panel in the editor's sidebar, with its own icon in the activity bar. Rin animates there, and the inbox opens in the same panel.
- **The status bar:** a small halo icon in the status bar stays visible even with the panel closed. Clicking it opens the panel.
- **Size:** 48 to 96 px in the panel; a 16 px halo in the status bar.
- **Identity, from the mascot sheet:** a soft white pixel blob, a floating halo, the checkered pixel motif on its side, subtle sparkles, a five-tone grayscale palette, and the line "a quiet little blob in a busy digital world."
- **The halo is the notification channel,** in the panel and the status bar alike. A steady glow means unread findings, a slow pulse means inspecting, and no glow means all clear. A count badge on the activity-bar icon shows unread findings.
- **Later, on the desktop:** a standalone Mac app will let Rin float on top of everything, outside the editor, using the same engine.

&#91;image: Mochi\_ Little Coding Companion.png\]

### Character system

Each expression and animation on the sheet maps to one product state, so the blob always tells the truth about what the engine is doing.

| From the sheet | Product state | Shown when |
| --- | --- | --- |
| Idle, idle motion, bobbing, looking around | Watching | Nothing pending; the agent is working or idle. Idle variations rotate every 20 to 60 seconds |
| Stretching | Settling | The agent stopped and Rin is waiting for files to go quiet |
| Reading (glasses) | Inspecting | Checks and probes are running |
| Thinking | Judging | A model is triaging the diff or comparing results |
| Curious | Suspected finding | Something looks wrong but the gate could not confirm it |
| Confused | Could not verify | A check could not run, such as an app that will not start |
| On fire | Confirmed break | Build broken, app will not start, or a confirmed regression |
| Exploding | Critical | A secret is about to be committed, or data could be lost. Reserved and rare |
| Happy | Verified fix | The failing check now passes and nothing else broke |
| Sleeping | Paused | The user paused Rin, or no agent activity for 30 minutes |
| Walking | Delegating | After Accept. Needs a carrying variant (below) |

**Rules:** on fire and exploding appear only for confirmed findings, never suspected ones. Celebrations are capped so they stay special.

**Assets the sheet is missing:**

- Delegating: Rin carrying a small envelope marked with the pixel motif toward the edge of the panel.
- Waiting on agent: shown between Accept and the verification result.
- Engine offline or error.
- A light-theme variant with a dark outline, since a white blob vanishes on light editor themes.
- Halo states: glow, pulse and off, as separate layers so they combine with any expression.

**Asset spec:** redraw the sheet as one consistent sprite set on a fixed pixel grid (for example 32 by 32), so pixel sizes match across frames. Export sprite sheets with a JSON atlas, scale only by whole numbers with nearest-neighbour filtering, animate at 8 to 12 frames per second, and keep each animation under about 12 frames.

### The inbox

The inbox sits under Rin in the panel: at most five findings, ranked by severity, then confidence, then recency. Clicking a finding's file reference jumps straight to that line in the editor.

| Part of a finding | Example |
| --- | --- |
| Label | Confirmed regression |
| Title | Password reset page crashes on submit |
| What happened | Submitting the form returns a server error since the agent's last change |
| Why it matters | Users cannot reset their password |
| Evidence | The failing step, a screenshot, the server log line, and the command with its exit code |
| Recommended action | A one-line preview: "I'll ask Claude Code to fix the reset handler" |
| Actions | Send to Claude Code · Not a problem · Snooze · Details |

- **Not a problem** asks for one tap of reason: false alarm, intended, or not now. Only "false alarm" counts against precision. "Intended" makes the new behaviour the reference for that probe, and "not now" keeps the finding open.
- Duplicate findings merge by signature. A dismissed signature never returns unless its evidence changes.
- Findings only at launch. Feature suggestions wait until trust is built.

### The dashboard

An editor tab inside VS Code, opened from the panel or the command palette.

- **Today:** verified catches, pending findings, and what each agent turn was checked for.
- **Findings:** every finding with filters, and a detail view with the evidence, a timeline and a one-click replay of the probe.
- **Project memory:** the vision note, invariants (up to about ten plain sentences of what must always hold), the confirmed start recipe, decisions, dismissed findings, and a log of exactly what was sent to the model provider, request by request. All editable.
- **Stats:** acceptance rate, verified fixes, and "could not verify" counts, shown honestly.
- **Recap card:** a weekly shareable image with counts only, no code or file names.
- **Settings:** model keys, monthly budget cap, quiet hours, and autonomy level.

### First run

The target is a first real result within the first session, before asking for any AI setup.

1. Install Riron from the Extensions view: the VS Code Marketplace in VS Code, or Open VSX in Cursor and Windsurf. Rin appears in the sidebar and waves.
2. Riron uses the open workspace as the project. It must be a git repository; Riron offers to initialize one.
3. Trust the project. Riron works only in workspaces the editor already trusts, and explains that it will run the project's own install, build, test and start commands, on copies, automatically.
4. Approve the Claude Code hook, shown as a diff before anything is written.
5. Confirm the detected install, build, test and start commands, or edit them once.
6. Riron runs fast checks and a start check on the current code and shows the first result. This snapshot becomes the starting point, not a known-good version. The free hosted AI allowance works from here on with no setup.
7. Optionally choose another AI source in settings: your own API key or a local model.
8. Optionally answer three questions for the vision note. The answer to "what must never break" becomes the first invariants.

## A session, end to end

This is the demo clip and the core loop. Each step names the blob state the user sees.

1. The developer asks Claude Code for a change. Rin is **watching**.
2. Claude Code finishes its turn and fires its Stop hook. Rin **stretches** while the files settle.
3. The engine snapshots the code and runs fast checks, then probes if the change touches runtime behaviour. Rin **reads**, then **thinks**.
4. A probe crashes the new version but not the trusted reference. The gate re-runs both in fresh copies: the reference passes again and the new version crashes again. Rin catches **on fire**; the halo glows.
5. The developer opens the finding in the panel, reads one plain sentence plus the evidence, and clicks Send to Claude Code. Rin **walks** off carrying the envelope.
6. Claude Code picks up the finding through Riron's local tool, or as context on the developer's next prompt, fixes the handler, and stops. Rin **waits**.
7. The engine re-runs the exact failing probe plus the regression set on the new code. It passes. Rin is **happy**, and the catch is counted as verified.

Other outcomes: the fix still fails (the finding reopens with the new evidence), the check cannot run (**confused**, labelled could not verify), or the developer taps Not a problem (the signature is muted and the reason is logged).

## Architecture

Riron is a VS Code extension plus a separate engine process on the user's machine. The extension owns everything the user sees. The engine does all the inspecting, in its own process, so the editor never slows down and the evaluation harness can run it with no UI.

&#91;embedded content: architecture · extension, Rin panel, engine, copies under test\]

Rin's panel and the dashboard tab talk to the engine through the extension, over a local connection. Claude Code reaches the engine through its hooks. The engine never runs Claude Code: accepted findings reach it through a local tool or as next-prompt context. The hosted AI relay arrives in Milestone 2.

## Languages and technology

The whole MVP is TypeScript. The VS Code extension owns the interface, and the engine runs as a separate Node process. Rust and Tauri are reserved for the later standalone Mac app, where floating Rin needs native windows.

| Part | Built with | Why | Rejected alternative |
| --- | --- | --- | --- |
| VS Code extension: activation, commands, status bar, panel, launching and supervising the engine | TypeScript, VS Code Extension API | Runs where developers already work; installs and updates through the marketplaces; one package covers VS Code, Cursor and Windsurf | A standalone desktop app first: harder to discover and install, and Mac-only at launch (planned for later) |
| Rin panel and inbox | TypeScript, React in a VS Code webview, HTML canvas for sprites | Webviews are how extensions show custom UI; shares code with the dashboard and the website | VS Code's built-in tree views, which can't animate Rin |
| Inspection engine | TypeScript on Node, a child process started by the extension | Separate process, so it survives UI crashes and runs headless in tests; Playwright and model SDKs are first-class in Node | Running inside the extension host, which would slow the editor during inspections |
| Browser probes | Playwright | Drives a headless browser to click, type and read pages, using the browser build pinned to the Playwright version so runs are reproducible | Free-form scripts written by the model |
| Code index | tree-sitter grammars through WebAssembly | One parsing library covers many languages. It reads syntax only; routes, frameworks and test coverage need adapters and runtime evidence | Per-language analyzers |
| Storage | SQLite | One local file, no server | A hosted database |
| Dependency vulnerabilities | OSV-Scanner, run as an external tool | Reads lockfiles for about 14 ecosystems | Writing our own |
| Static security rules | Semgrep Community Edition, run as an external tool | 18 generally available languages | Model-only review |
| Secret scanning | Gitleaks, run as an external tool | Fast, runs on every write | Model-only review |
| Model gateway | A TypeScript module speaking the common provider APIs | Swap DeepSeek, Claude or a local model without code changes | Hard-wiring one vendor |
| Probe format | A JSON schema, validated before anything runs | The model fills in data, never code | Letting the model write shell commands |
| Dashboard | TypeScript, React in a webview editor tab | Shares components with the inbox | A hosted website |

**Notes and known risks:**

- The extension itself stays light: anything heavy runs in the engine process, never in the extension host, so the editor never stutters.
- Webviews run under a strict content security policy and talk to the extension by messages. Only the extension connects to the engine.
- One extension package is published twice: on the VS Code Marketplace for VS Code, and on Open VSX for Cursor, Windsurf and other VS Code-based editors. Check each editor's support for the APIs used before claiming it.
- Riron listens to Claude Code's hooks, not to the editor, so it works whether Claude Code runs in the terminal or in its own VS Code extension.
- Playwright uses the browser build pinned to its version, downloaded on first probe, so results match between your machine, the evaluation harness and users.
- How the engine gets its Node runtime (VS Code's own, or a bundled one) is settled in the Milestone 2 extension spike.
- Check the licences of OSV-Scanner, Semgrep and Gitleaks before bundling them.
- The later Mac app reuses the engine. Tauri's macOS transparency limits (a private API, so no Mac App Store) apply then, not now.

## The catching method

The method is intent-targeted differential probing with an independent gate. The AI decides what to try; a trusted reference version of the app, runtime signals and existing tests decide what is correct; a separate checker confirms every finding before the user sees it.

### Principles

1. **The model never writes expected values.** It proposes scenarios and inputs only. Studies of model-written assertions found them right roughly half the time or less, so they cannot be the judge.
2. **Correctness comes from a ranked list of oracles,** strongest first:
   1. Build, start and crash signals: the build fails, the app will not start, a page throws, a request returns a server error.
   2. Existing tests compared with their last known-good result.
   3. The trusted reference version of the app (see Reference policy), run on the same probe.
   4. The agent's own claims, turned into probes.
   5. The vision note.
   6. Model judgment alone, which can only ever produce a suspected finding.
3. **Differential, with noise cancelled.** Each probe runs on the new version and on the trusted reference. The reference also runs twice, and anything that differs between those two runs (timestamps, random IDs, ordering) is treated as noise and ignored. This is the technique Twitter's Diffy used for service regression testing.
4. **An independent gate.** It confirms the regression, not just the symptom. A separate checker, with no access to the generator's reasoning, re-runs the probe on both versions in fresh copies: the reference must pass and the new version must fail, after noise filtering, on repeated runs. Repeats start at two and are tuned with the evaluation harness.
5. **Probes are data, not code.** The model fills in a strict JSON format (an HTTP request, a command with arguments, or browser steps using visible labels). The harness runs them. The model never writes shell commands, which keeps it safe, language-independent and far less flaky.
6. **Every confirmed probe becomes a permanent check** that replays later with no model call, so the system gets cheaper and stronger over time.

### When inspection runs

All checks, including security scans, run only on settled code. Half-written code produces junk findings.

- **Trigger:** Claude Code's Stop hook, which fires when the main agent finishes its turn, posts to the engine on localhost. SubagentStop is ignored, because a finished subagent does not mean the turn is over. The hook only notifies and returns at once. It must never block, because a blocking Stop hook makes Claude keep working.
- **Settle:** wait for about 15 quiet seconds with no file changes. If the user sends the agent a new prompt in the meantime, the pending run is cancelled.
- **Snapshot:** record the full working tree as a git tree through a temporary index. It includes untracked files and leaves out ignored ones such as node\_modules and .env. The tree ID identifies the snapshot. Git cannot check out a bare tree, so the tree is wrapped in a temporary commit and checked out into a Riron-owned folder. The user's branch, index, refs and working files are never changed; Riron only adds git objects, plus a worktree registration it removes after each run if worktrees are used. This was confirmed in a scratch repository on Nov 15.
- **Stale results are thrown away.** If the files change while checks run, the result is shown only if its tree ID still matches the code; otherwise it is discarded and the new state is queued.
- **One run per project at a time.** A newer settle replaces any queued run.
- **One exception:** secret scanning runs on every write, because a leaked key is urgent. It interrupts only when the secret sits in a file git would commit.

### Evidence ladder

Riron says exactly what each result establishes, and never claims an app is bug-free.

| Evidence | What it establishes |
| --- | --- |
| Deterministic check | A specific build, test or scanner passed or failed on this snapshot |
| Differential probe | The new version behaves differently from the trusted reference on this input |
| Gate confirmation | That difference repeats in fresh copies: the reference passes, the new version fails |
| Verification | The original failure no longer occurs and the regression set still passes, under the tested conditions |

Labels, dashboard text and marketing use these meanings. "Verified fixed" means the last row, nothing more.

### Reference policy

The reference is the version every new snapshot is compared against. A broken version must never become trusted by accident.

- **Starting point:** the snapshot taken at setup. It is called a starting point, never known-good. Problems already in it are not regressions, but crashes and failing checks are still shown as existing issues.
- **Clean reference:** advances automatically to the latest snapshot whose inspection finished with no open confirmed findings.
- **Held reference:** while a confirmed finding is open, later turns keep comparing against the last clean reference, so the regression stays visible.

How dismissals affect it:

- **Intended:** the new behaviour becomes the reference for that probe.
- **False alarm:** the hold is released, and the probe's noise rules are updated.
- **Not now:** the hold stays. After about five held turns, Riron asks whether to accept the current state as a new starting point.

No dismissal is treated as evidence that behaviour is correct. The five-turn limit is a starting guess to tune in beta.

## The catching pipeline

Every agent turn flows through the same stages. Cheap deterministic stages run first and decide whether the expensive ones run at all.

&#91;embedded content: catching pipeline · one agent turn\]

Fast-check failures, such as a broken build or a newly failing test, skip the probe stages and go straight to the gate.

| Stage | What happens | AI? |
| --- | --- | --- |
| 0. Settle and snapshot | Wait for quiet files, record the tree ID, check it out into a worktree | No |
| 1. Triage | Score risk from what changed: skip docs and formatting, flag runtime code, routes, data models, auth and dependency changes | No |
| 2. Fast checks | Install from cache, build, typecheck, lint, tests related to the change, OSV-Scanner, Semgrep, Gitleaks. Compare each result with the trusted reference's cached result | No |
| 3. Context slice | From the diff, collect the files that depend on it, the tests that cover it, the enclosing modules, the agent's final message, the vision note and past dismissals | No |
| 4. Intent | List the claims (what should now work) and the risks (what could have broken) | Yes, small model |
| 5. Probes | Write 5 to 15 probes in the JSON format, aimed at the claims, the risks and the edge-case catalogue | Yes |
| 6. Differential run | Start the trusted reference twice and the new version once, each on its own port with a fresh copy of seed data. Run every probe and capture status codes, responses, console errors, server logs, screenshots, exit codes and timing | No |
| 7. Compare | Remove noise fields learned from the two reference runs. Crashes, server errors and hangs are flagged directly | No |
| 8. Judge | For differences that remain, decide whether the agent's intent explains them (an intended change) or not | Yes |
| 9. Gate | In fresh copies, re-run the probe on both versions: the reference must pass and the new version must fail, repeatedly. A separate checker confirms the scenario is realistic | Partly |
| 10. Rank and cap | Merge duplicates, rank by severity and confidence, show at most five | No |
| 11. Delegate | On Accept, package the finding, evidence, reproduction steps, the code slice and the check that must pass, and make it available to the user's Claude Code through a local tool or as next-prompt context | No |
| 12. Verify | After the agent's next turn settles, re-run the exact reproduction plus the regression corpus | No |
| 13. Promote | Save the confirmed probe to the project's regression corpus | No |

### How much runs, by risk

- **Low risk** (docs, comments, formatting): snapshot and secret scan only.
- **Medium risk** (internal logic, no user-facing change): fast checks.
- **High risk** (routes, pages, data, auth, a feature the agent claims to have added): the full pipeline.
- **On demand:** an Inspect everything button explores the main routes and pages, outside the per-turn budget.

### Speed and cost

- When the last turn was clean, its snapshot is the new reference, so its results are already cached by tree ID. While a finding is open, the held reference stays cached too.
- The previous and new versions run in parallel and share one dependency cache. Server processes stay warm between turns and restart only when relevant files change.
- Tests are limited to those related to the changed files when the test runner supports it.
- Probe count scales with risk, and a run stops early once a confirmed failure is found.
- Model prompts put stable material first (project map, vision note) and the diff last, so providers that cache prompts bill the repeated part cheaply.

### Side effects

Probes that write data run against a fresh copy of the seed data for each version. Environment variables are stripped and replaced with fakes, so the app cannot pick up the user's real keys from its environment. That does not stop code from reading credential files on disk; the security model covers that boundary. Diffy ignored side-effecting requests by default for the same reason; Riron handles them by isolating state instead.

## Edge cases, context, language support and models

Real edge cases come from a fixed catalogue the model chooses from, aimed by the agent's claims and risks, not from open-ended imagination. The project context is built locally and sliced per turn, so the model sees what matters and nothing more.

### Edge-case catalogue

For each turn, the probe writer picks the categories that match the claims and risks. The harness requires a mix, so probes do not all test the happy path.

| Category | Example probes |
| --- | --- |
| Boundaries | 0, 1, the maximum length, negative numbers, the last day of a range |
| Empty and missing | An empty form, a missing field, an empty list, a null value |
| Size | 10,000-character text, a large upload, enough items to force pagination |
| Text encoding | Emoji, accents, right-to-left text, leading and trailing spaces |
| Hostile input | Quotes, HTML and script tags, SQL-like strings, "../" in file paths |
| Auth and session | Logged out, an expired session, another user's record ID |
| Repetition and timing | Double submit, rapid clicks, two tabs, retry after a failure |
| Navigation | Back button, refresh mid-flow, deep link to a later step |
| Time | Time zones, a daylight-saving change, end of month, leap day |
| Failing dependencies | An external API stub that returns an error or times out |
| State order | Create, delete, then view; edit something already deleted |

### How the AI knows the project

- **Local index, built without AI:** the file tree, imports between files (parsed with tree-sitter), symbols, detected routes and pages, which tests cover which files, and git history.
- **Cached summaries:** a small model summarizes each file once, keyed by its content hash, and rolls those into a module and project map. Unchanged files cost nothing again.
- **Project memory in SQLite:** the vision note, the confirmed start recipe, decisions, every finding with its outcome, dismissed signatures with their reasons, and the confirmed probes.
- **The slice for each turn:** the diff, the whole enclosing modules (more surrounding code improved assertion accuracy in one study), direct dependents, covering tests, the project map, the vision note, the agent's final message and related past findings.
- **Limits:** a hard token cap per turn; `.env` files, keys, generated and vendored files are never read.
- **The agent's side:** hook events give the session ID and the agent's actions. The transcript files exist, but their format is internal and changes between versions, so they are read defensively and never relied on.

### Language support

Adding a language means adding a stack adapter, which is mostly a data file. Adapters extend which projects Riron can build and run; they do not make Riron understand every language automatically. An adapter lists how to detect the stack, install, build, typecheck, run tests, run related tests, start the app, tell when it is ready, find routes, and reset seed data.

| Tier | What runs | Languages |
| --- | --- | --- |
| Tier 0 | Build, tests and scanners compared with the baseline | Any language with an adapter |
| Tier 1 | Differential probing over HTTP, the command line or a browser | Any app that runs as a process |
| Tier 2 (after launch) | Native property-based and mutation tests for library code | Per language, best for common ones |

Milestone 1 supports Node/TypeScript web apps only (npm, pnpm, yarn), so the method is proven in one controlled environment. Python (pip, poetry, uv) and a custom adapter, where the user types the commands, follow before beta if the gates land on time, otherwise after launch. Go, Rust, Java and Kotlin, Ruby, PHP and .NET follow after launch. Probing at the process boundary matters here: model-written reproduction tests score noticeably worse outside Python, especially for Go and C++.

### Models

| Role | Model class | Why |
| --- | --- | --- |
| Triage, file summaries, intent | Small and cheap | High volume, simple judgments |
| Probe writing, difference judging | Stronger | These decide finding quality |
| Gate checker | A different model, or at least a fresh context with none of the writer's reasoning | Avoids the same mistake confirming itself |
| Private mode | A local model | Code never leaves the machine; lower quality. An unsupported advanced setting at launch |

Riron's AI is hosted by default, so the app needs no key and no account. Hosted calls go through a small Riron-run server, the relay. Riron cannot use the user's Claude subscription for its own AI work: Anthropic does not permit third-party products to route requests through Free, Pro or Max plan credentials. So every model call is paid by the relay or by the user's own key, or runs locally.

### The free version

| Layer | What it includes | Limit |
| --- | --- | --- |
| Deterministic checks | Builds, typecheck, tests compared with the reference, scanners, start and crash checks, probes generated from routes, pages and CLI commands, and regression replays | Unlimited |
| Hosted AI inspections | Intent, AI-written probes, difference judging and plain-language summaries, through the relay on the cheapest model that passes the harness | A weekly allowance per install (starting value: 50 a week, tuned with beta data) |
| Unlimited AI | A local model (Macs with 24 GB or more recommended) or the user's own API key | None |

When the allowance runs out, Rin says so and keeps running the deterministic checks.

### Cost control

- **A monthly ceiling on the total hosted bill,** set in the relay (starting value: $50, to confirm). When it's reached, hosted AI pauses for everyone until the next month, and deterministic checks continue.
- **Per-install weekly allowance and per-IP rate limits.**
- **The relay holds the prompt templates.** The app sends only structured data (the diff excerpt, the claims), so the relay can't be used as a free general-purpose chatbot.
- **AI is spent only where it pays off:** on high-risk turns, with one combined call per inspection where possible. Confirmed probes replay later with no model.
- **Expected cost:** roughly half a cent to a cent per AI inspection on a cheap model. This is an estimate to measure in Phase 1. At $50 a month, that's about 5,000 to 10,000 AI inspections in total.
- **Model choice:** the harness compares DeepSeek, gpt-oss-120b and a Qwen model. Development uses free tiers that don't train on inputs. Unofficial "free GPT" proxies are never used.

### Accounts

There are no accounts at launch. Each install gets an anonymous token from the relay on first launch, used only for the allowance and rate limits. Accounts arrive later, with a web dashboard, settings sync or a paid tier.

### How Riron reads your code

Riron runs on the user's machine and reads the open workspace directly, through the extension. There are no uploads and no GitHub access, and no extra macOS permission prompt, because Riron works within the editor's existing access. The project must be a git repository. Only excerpts of changed code leave the machine, and only for AI inspections.

## Finding states and severity

Only verified fixes count toward the headline number. Suspected findings live in the dashboard and reach the inbox only when nothing confirmed is waiting.

| Label | Meaning | Counts as a catch | Blob |
| --- | --- | --- | --- |
| Confirmed | The gate confirmed, in fresh copies, that the reference passes and the new version fails | Not yet | On fire, or exploding if critical |
| Suspected | A model judgment, or a difference the gate could not reproduce | No | Curious |
| Could not verify | A check could not run, such as missing credentials or an app that will not start | No | Confused |
| Verified fixed | After the agent's fix, the reproduction and the regression corpus pass | Yes | Happy |
| Still failing | The reproduction fails after the agent's fix; the finding reopens with new evidence | No | On fire |
| Dismissed | The user tapped Not a problem; the reason is logged and the signature muted | No | None |

| Severity | Examples |
| --- | --- |
| Critical | A secret in a file git will commit, data loss, a confirmed security hole such as one user reading another's records |
| High | The build is broken, the app will not start, a core flow crashes, a previously passing test now fails |
| Medium | An edge-case input causes a server error in a secondary flow |
| Low | Console errors or warnings with no visible effect |

## KPIs

The KPI that matters most is confirmed-finding precision, because trust drives retention and retention drives downloads. All targets below are starting guesses to revise after Phase 1 data. Product KPIs come from opt-in anonymous counts only, never code.

### Engine quality

| KPI | Definition | Beta target | Launch target |
| --- | --- | --- | --- |
| Confirmed precision | Share of confirmed findings judged valid, from the evaluation corpus and a monthly manual review of real findings. Not the same as acceptance | 85% or more | 90% or more |
| Suspected precision | The same, for suspected findings | 50% or more | 60% or more |
| False-alarm rate | Share of shown findings dismissed as "false alarm". "Intended" and "not now" are excluded | 15% or less | 10% or less |
| Planted-bug recall | Share of seeded bugs in the evaluation corpus that are caught, also reported by severity, bug category, app layer and probe type | 40% or more | 55% or more |
| Acceptance rate | Share of confirmed findings sent to the agent | 50% or more | 60% or more |
| Verified-fix rate | Share of delegated findings verified fixed within two agent turns | 60% or more | 70% or more |
| Could-not-verify rate | Share of high-risk turns where probing could not run | 35% or less | 25% or less |
| App-start success | Share of projects whose start recipe works after one confirmation | 70% or more | 85% or more |
| Flake rate | Share of confirmed findings that later fail to reproduce | 5% or less | 3% or less |
| False positives per 100 inspections | Confirmed findings later judged invalid, per 100 completed inspections | 3 or fewer | 2 or fewer |
| Inspection completion | Share of relevant agent turns inspected to completion | 80% or more | 90% or more |

### Product

| KPI | Definition | Beta target | Launch target |
| --- | --- | --- | --- |
| Activation | Share of installs that finish setup and see a first inspection result in the first session | 50% or more | 60% or more |
| Time to first result | Median minutes from install to the first deterministic inspection result, with no AI key needed | 10 or less | 5 or less |
| Early catch rate | Share of active users with a verified catch in their first 7 days | 30% or more | 40% or more |
| Day-7 retention | Share of installs still active on day 7 | 30% or more | 30% or more |
| Day-30 retention | Share of installs still active on day 30 | 15% or more | 20% or more |
| Catches per weekly user | Verified catches per weekly active user. Observational only: a quiet week on a stable app is not a failure | 1 or more | 1.5 or more |
| Recap share rate | Share of weekly actives who share a recap card | 3% or more | 5% or more |

**Download ladder after launch:** 2,000 to 5,000 at 3 months, 10,000 to 15,000 at 6 months, 30,000 to 40,000 at 12 months, 100,000 or more at 24 months. Falling well behind at month 6 means changing positioning or content, not pushing harder on the same thing.

### Performance and cost

| KPI | Definition | Beta target | Launch target |
| --- | --- | --- | --- |
| Idle memory | Extension plus engine, with no probe running | 250 MB or less | 200 MB or less |
| Idle CPU | Average while watching | 2% or less | 1% or less |
| Fast-check latency | Median seconds from settle to fast-check result, small project | 90 or less | 60 or less |
| Probe latency | Median minutes from settle to probe result | 5 or less | 3 or less |
| Model cost per turn | Median model spend per inspected turn | $0.08 or less | $0.05 or less |
| Crash-free sessions | Share of sessions without an engine or UI crash | 98% or more | 99.5% or more |

## Evaluation harness

The engine is tested like a product of its own: every engine change runs against a fixed corpus, and the engine-quality KPIs come from that run, not from impressions.

- **Planted-bug projects:** 5 to 10 small working apps across the MVP stacks (for example a Next.js app, an Express API, a Flask app and a command-line tool). A script injects known bugs, one at a time, as if an agent had written them. Measures recall and whether verification correctly fails on a wrong fix.
- **Clean changes:** an equal number of correct, harmless changes. Any finding on these is a false alarm. Measures precision.
- **Real bugs:** 20 to 50 bugs collected from your own projects and early testers, each with the commit that introduced it and the fix.
- **Recorded sessions:** real streams of Claude Code hook events, replayed through the engine. Makes runs deterministic and catches regressions in settle and snapshot logic.
- **Edge fixtures:** a monorepo, a repo with no tests, a very large repo, flaky tests, a branch switch mid-run, a rebase, a detached HEAD, generated files, and an app that needs secrets to start.
- **Placebo check:** run the probe stage with scrambled intent now and then. If results barely change, the intent stage is not pulling its weight. One audit of model-written tests used this trick and found that a celebrated feedback loop added little.
- **Cost and latency:** every harness run logs tokens, dollars and time per stage, so a cheaper model can be tested in one run.

Every seeded bug is tagged by severity, category, app layer and probe type, so recall is reported per category, not only in aggregate. Each month, a sample of real findings is reviewed by hand to check precision independently of user taps. The harness is built in Milestone 1 alongside the engine, runs nightly, and blocks any release that lowers confirmed precision.

## Security and privacy model

Riron reads source code and runs apps an agent just changed, so trust is a feature. It separates three layers of isolation and claims only what each one actually delivers.

| Layer | What it does | What it does not do | Status |
| --- | --- | --- | --- |
| Source isolation | Snapshots in a Riron-owned folder; the user's folder, branch and index are never changed | Stop running code from reaching the rest of the machine | Milestone 1 |
| Process isolation | Stripped environment with fake values, time and memory limits, the whole process tree killed after each run, random ports, browser locked to localhost | Stop code from reading files the user's account can read, or from making network calls | Milestone 1 |
| Operating-system sandbox | Restricts file and network access at the OS level | Depends on the OS and its sandbox tools | Chosen after the OS decision. Until it exists, runtime checks run only in trusted projects, with the boundary stated plainly |

**Trust boundary.** Runtime checks run only in projects the user marks as trusted, inside workspaces the editor itself trusts. Riron runs the project's own commands, the same ones the agent and the user already run, but automatically, sooner and more often. Riron never describes runtime checks as sandboxed unless the OS layer is in place.

- **Install guard:** when the agent adds or changes dependencies, Riron runs OSV-Scanner first and asks before installing, or installs with install scripts disabled where the package manager supports it.
- **Local server:** the engine listens on 127.0.0.1 only, on a random port, and every request (hooks and UI) must carry a per-install token. It rejects requests from web pages, so a malicious site cannot poke it.
- **What leaves the machine:** model calls can carry code slices, file summaries, agent messages, the vision note and past findings, after secret redaction. Every request is logged in the dashboard with the files it included, and an optional setting asks before each send. Private mode uses a local model.
- **Logins:** Riron never uses the user's Claude subscription, for AI or for delegation, because Anthropic does not permit third-party products to route requests through Free, Pro or Max credentials. Bring-your-own-key means a model provider's API key.
- **Never read:** `.env` files, key files, and anything Gitleaks flags.
- **Prompt injection:** code, comments and agent messages are treated as data. Because the model can only fill in probe data, an injected instruction cannot make it run commands.
- **Delegation:** the user sees the exact prompt before it goes to the agent. Nothing is sent automatically in the MVP.
- **Keys and updates:** API keys are stored in the editor's secret storage. Updates ship through the marketplaces.
- **Telemetry:** opt-in, anonymous counts only. No code, file names or findings text.

## MVP scope

The MVP proves the core loop on one agent, one operating system and two stacks. Everything else waits until after launch.

| Area | In the MVP | Deliberately later |
| --- | --- | --- |
| Agents | Claude Code | Cursor first, then Codex and others |
| Operating system | Mac, Windows and Linux through the extension; tested on macOS first | A standalone Mac app with floating Rin |
| Stacks | Node/TypeScript web apps. Python and a custom adapter before beta if on schedule | Go, Rust, Java and Kotlin, Ruby, PHP, .NET |
| Checks | Fast checks, security scanners, differential HTTP and browser probes, the gate, verification | Native property and mutation tests, full-app exploration, performance testing |
| Findings | Bugs, regressions, failed agent claims, security issues | Feature suggestions, design drift, goal-drift review |
| Inbox | Up to 5 ranked findings with Send, Not a problem, Snooze, Details | Filters, search, snooze rules |
| Character | All states in the character table plus the missing assets | Skins, alternate characters, unlockables |
| Dashboard | Today, findings, project memory, stats, recap card, settings | Cloud sync, public share links |
| Models | Hosted relay with a weekly free allowance and a monthly ceiling. Own key, and a local model as an advanced setting | A paid tier with unlimited hosted AI |
| Autonomy | Always asks before sending to the agent | Automatic delegation of routine, reversible fixes |

## Build plan

Build the engine before the blob: accuracy and the hand-off decide whether this works, and the character is the easy part. The plan runs 20 to 25 weeks at roughly full-time effort, to be re-estimated once weekly hours are set, with four gates that can stop or redirect it.

&#91;embedded content: roadmap · 8 phases, 4 gates\]

A missed gate means fixing that stage before building the next, not pushing on. The thresholds come from the KPI tables.

### Milestones

The central claim is proven headless before any interface polish.

| Milestone | Phases | Done when |
| --- | --- | --- |
| 1. Core verification prototype | 0 to 2 | On Node/TypeScript web apps, the engine hears a real Claude Code turn, snapshots it safely, starts both versions, runs AI-written probes, confirms a planted regression through the gate, re-verifies after a fix, and prints the evidence from a command line. Three to five testers judge the findings useful |
| 2. Usable VS Code extension | 3 to 5 | The VS Code extension's Rin panel, inbox, delegation, dashboard and first run work end to end on real projects, and the AI relay with its allowance and budget ceiling is live |
| 3. Beta and launch | 6 to 7 | Beta KPIs met, then the launch campaign |
| 4. Riron for Mac (later) | After launch | A standalone Tauri app with floating Rin on the same engine, for terminal-only users and anyone who wants Rin outside the editor |

### Milestone 1 tasks

Each row is one Claude Code task. Status moves through Planned, Next, In progress, Implemented (code written), Tested (automated tests pass) and Verified (you checked it yourself).

| # | Task | What it proves | Status |
| --- | --- | --- | --- |
| 1 | Repo scaffold and snapshot module | Snapshots are exact and never change the user's git state (Spike C) | Tested; awaiting manual check |
| 2 | Hook receiver and settle detector | Riron hears the right event and waits for quiet files (Spike B) | Next |
| 3 | Run harness | A Node app starts from a recipe, readiness is detected, limits apply, the process tree is killed | Planned |
| 4 | Probe format v0 and differential runner | HTTP probes run on both versions with noise cancelled (Spike D) | Planned |
| 5 | Evaluation corpus v0 | Two planted-bug Node apps plus clean changes, with a scoring script | Planned |
| 6 | Delegation spike | Claude Code picks up an accepted finding through a local tool or next-prompt context, with Riron never using the user's login (Spike E) | Planned |
| 7 | Fast checks and reference cache | Build, typecheck, related tests and scanners compared with the reference | Planned |
| 8 | Model gateway, intent and probe writing | AI-written probes within budgets | Planned |
| 9 | Browser probes | Playwright steps with the pinned browser | Planned |
| 10 | Gate and reference policy | Confirmed findings and safe reference advancement | Planned |
| 11 | Headless report and tester round | Evidence printed from the command line; testers judge it | Planned |

### Repo layout

One monorepo with pnpm workspaces:

```text
riron/
  apps/
    vscode-extension/  TypeScript: activation, commands, status bar, Rin panel and dashboard webviews, engine supervisor
    mac/               Later: Rust and Tauri standalone app with floating Rin
    website/           Astro site (see the brand and website plan)
  packages/
    engine/            TypeScript, Node: hooks server, settle, snapshot, pipeline, store
    probe-dsl/         JSON schemas and runners for HTTP, CLI and browser probes
    adapters/          Stack adapter data files (node, python, custom)
    llm-gateway/       Provider-agnostic model calls, budgets, caching
    ui/                React components and Rin's sprite player, shared by the panel, dashboard and website
    shared/            Finding schema, event types, severity rubric, brand tokens
  services/
    relay/             Milestone 2: the hosted AI relay
  evals/               Planted-bug apps, clean changes, real bugs, recorded sessions
  assets/sprites/      Sprite sheets and JSON atlases
  docs/                This plan, decisions, the probe format spec
```

### The first two weeks

Five spikes, each a day or two, prove the risky plumbing before real code is written.

- [ ] Set up the monorepo, continuous integration and linting
- [ ] Spike A: an extension skeleton: Rin animating in a sidebar webview, a status bar halo, and the engine process started and stopped by the extension, tested in VS Code and Cursor. Runs at the start of Milestone 2
- [ ] Spike B: Claude Code's Stop and UserPromptSubmit hooks posting to a localhost server and returning immediately, confirming that Stop fires only when the main turn ends
- [ ] Spike C: a snapshot through a temporary git index and a temporary commit, confirming your own git state is untouched across staged, unstaged, untracked and ignored files, branch switches, detached HEAD, rebases, submodules, symlinks, and cleanup after an interrupted run
- [ ] Spike D: one sample app started as old and new versions on two ports, three hand-written JSON probes, results compared with noise removed
- [ ] Spike E: `claude --resume <session-id> -p` is replaced: test the compliant hand-off instead. A local tool Riron provides that Claude Code calls to fetch an accepted finding, and the finding added as context to the user's next prompt, with Riron never running Claude Code itself
- [ ] Write the finding schema and the probe JSON schema
- [ ] Build the first two planted-bug apps for the evaluation corpus
- [ ] Start redrawing the mascot sheet as a consistent sprite set

If Spike E shows that resume cannot use the user's own login, delegation launches with copy-to-clipboard and an API-key option, and nothing else changes.

## Risks and mitigations

The two risks that can sink the project are noisy findings and apps that will not start automatically. Both are measured from Phase 1, not discovered in beta.

| Risk | Why it matters | Mitigation |
| --- | --- | --- |
| Noisy or wrong findings | A companion that cries wolf gets muted, then uninstalled | Model never writes expected values, noise cancellation, the gate, confirmed-precision KPI blocking releases |
| Apps that will not start automatically | No start, no probes | Adapters, a one-time confirmed start recipe, fake environment values, honest "could not verify" |
| Vague agent intent | Probes aim poorly; one reproduction study saw success fall from 45.5% to 31.4% on vague issues | Edge-case catalogue gives coverage even when intent is thin; the vision note fills gaps |
| First run on a project | Differential checks only catch changes, not bugs that already existed | Say so plainly; fast checks and runtime signals still catch existing crashes |
| Delegation depends on Claude Code behaviour | Resume and login rules could change | Spike E early; delegation uses only first-party paths (a local tool Claude Code calls, or next-prompt context); clipboard fallback |
| Agent vendors build their own checking | The gap Riron fills could shrink | Ship fast; lean on independent verification and cross-agent support later |
| Extension platform limits | Webview restrictions, the editor must be open, and VS Code-based editors differ | Heavy work stays in the engine process; test in each editor before claiming support; the Mac app later covers use outside the editor |
| Model cost on a free tool | A viral spike could create bills | Bring your own key, per-turn and monthly caps, deterministic fallback |
| Running code safely | Probes could trigger side effects | Probes as data, fake environment, fresh seed data per run |
| Clones | A blob with an inbox is easy to copy | Compete on finding quality, speed and brand |
| Burnout | The likeliest way this ends | Gates with written criteria, small scope, a month's wait before reacting to any competitor |
| A broken version becomes trusted | Regressions silently disappear from later comparisons | Reference policy: the reference is held while a confirmed finding is open, and dismissals never certify behaviour |
| Running agent-changed code | Install scripts, tests or the app can reach files and the network the user can reach | Trust prompt, install guard, process limits, an OS sandbox chosen after the OS decision, and no safety claims beyond what is built |

## Launch plan

Go public once the full loop works, with polished clips of the finished product rather than a build diary. Treat launch as a two-week campaign with the content ready before day one.

- **Hero clip:** the agent says "done," Rin catches fire, the developer taps Send, the fix lands, Rin is happy. Under 30 seconds, understandable in five.
- **Content bank:** 15 to 20 clips ready before launch, posted daily for two weeks. Every clip shows a real catch.
- **Channels:** X, YouTube Shorts and developer creators, Reddit developer communities, Hacker News and Product Hunt, staggered so each gets its own moment. TikTok and Reels are secondary. The marketplace listing itself is a channel: its name, icon, screenshots and description are tuned for marketplace search.
- **Early users:** 10 to 20 people lined up to try it and share on day one.
- **Your marketing friend:** reviews the hero clip, storyboards the content bank, picks 3 to 5 creators, and pressure-tests hooks. Agree what he does and what he receives before serious work starts.
- **Keep private until launch:** how detection and verification work internally, and the roadmap.
- **Two small exceptions:** post the working loop with a waitlist after the delegation gate, and tell one friend or community your launch date for accountability.

## Time, budget and sustainability

Your time is the biggest cost, followed by a few fixed bills. Set limits for both before writing code.

- **Time:** a weekly hour budget and a review date at each gate.
- **Spending cap:** a monthly maximum, with a plan for what happens if a spike passes it.
- **Fixed costs:** free VS Code Marketplace publisher and Open VSX accounts (an Apple developer account only for the later Mac app), a domain, and trademark checks on the final name.
- **Model costs:** paid by users through their own keys; your own costs are development and the evaluation harness.
- **Funding:** choose one before launch from donations, sponsors, a later optional paid tier, or savings with a hard limit.
- **Licence:** open source builds trust and visibility but makes cloning easier; closed source keeps control.
- **Support:** one channel, Discord or GitHub issues, and a weekly slot to answer it.
- **After 100,000:** decide now whether you keep maintaining it, hand it off, or stop.

## Open decisions

The first four block Phase 0. The rest can wait until the gate named beside them.

- [ ] Marketplace publisher name and extension ID (before beta)
- [ ] Weekly hour budget and review dates (re-estimates the schedule)
- [ ] Monthly ceiling for hosted AI across all users (starting value $50), plus your own development spend
- [ ] Delegation login path, settled by Spike E
- [ ] Worktree or plain-folder snapshots, settled in Task 1 by checking whether common test runners need git
- [ ] Gate repeat count and settle wait, tuned with the harness (Phase 1)
- [ ] OS sandbox mechanism, after the OS decision (before beta)
- [ ] Probe-writing and gate models, chosen from harness results (findings-quality gate)
- [ ] Whether invariants improve recall, from a harness comparison (Phase 2)
- [ ] Held turns before re-baselining, from beta data
- [ ] Trademark, domain, app store and handle checks for Riron and Rin (before launch)
- [ ] Open source or closed source (before beta)
- [ ] Funding model (before launch)
- [ ] Support channel and who answers it (before beta)
- [ ] Telemetry wording and opt-in screen (before beta)
- [ ] What happens at 100,000 downloads (before launch)

## Sources

- [Mutation-Guided LLM-based Test Generation at Meta](https://arxiv.org/abs/2501.12862)
- [Just-in-Time Catching Test Generation at Meta](https://arxiv.org/pdf/2601.22832)
- [Agentic Property-Based Testing: Finding Bugs Across the Python Ecosystem](https://arxiv.org/abs/2510.09907)
- [SWT-Bench: Testing and Validating Real-World Bug-Fixes with Code Agents](https://arxiv.org/abs/2406.12952)
- [AssertFlip: Reproducing Bugs via Inversion of LLM-Generated Passing Tests](https://arxiv.org/abs/2507.17542)
- [Multi-SWT-Bench: A Multilingual Benchmark for Reproduction Test Generation](https://arxiv.org/html/2609.34752)
- [Auditing Feedback-Driven Evolution in LLM Test Generation under the Oracle Problem](https://arxiv.org/abs/2608.19626)
- [Understanding LLM-Driven Test Oracle Generation](https://arxiv.org/html/2601.05542v1)
- [AnyPoC: Universal Proof-of-Concept Test Generation](https://arxiv.org/pdf/2604.11950)
- [Diffy: Testing services without writing tests (Twitter)](https://blog.x.com/engineering/en_us/a/2015/diffy-testing-services-without-writing-tests)
- [Diffy repository (archived)](https://github.com/twitter-archive/diffy)
- [Claude Code hooks reference](https://code.claude.com/docs/en/hooks)
- [Claude Code headless mode](https://code.claude.com/docs/en/headless)
- [Claude Code sessions](https://code.claude.com/docs/en/sessions)
- [How Claude Code stop hooks work (Stop versus SubagentStop)](https://amitkoth.com/claude-code-stop-hooks)
- [Tauri 2 configuration reference](https://v2.tauri.app/reference/config/)
- [Tauri 2 window options (transparency and the App Store)](https://deploy-preview-3424--tauri-v2.netlify.app/reference/javascript/core/tauri-apps/namespaces/window/interfaces/windowoptions)
- [Playwright browsers](https://playwright.dev/docs/browsers)
- [OSV-Scanner supported languages and lockfiles](https://google.github.io/osv-scanner/supported-languages-and-lockfiles)
- [Semgrep supported languages](https://docs.semgrep.dev/supported-languages)
- [DeepSeek model lineup and pricing](https://platform.teamai.com/blog/large-language-models-llms/understanding-the-different-deepseek-models/)
