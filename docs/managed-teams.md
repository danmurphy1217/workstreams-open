# Managed Claude team runtime

## Boundaries

The installed Codex flow and the managed Claude lane live side by side. In a managed launch, **Start a team** creates a Claude run; **Resume a session** still connects an existing native session. Neither choice is selected automatically. Nothing is installed by creating a review branch.

A run starts from the selected repository's committed HEAD in a private, no-remote clone. Runtime-created commits use the selected repository’s configured Git name and email, falling back to the user’s global Git configuration. Missing identity blocks starting a team or landing changes in a resumed team rather than generating an unrecognized author. Provider sandboxing and Git isolation remain unchanged. The lead can read files and inspect integration evidence, but it has no file-write or shell tool. Each code-writing implementor receives a separate, runtime-created branch and worktree plus only Workstreams tools. Approved checks run without network in the macOS process sandbox. Dependencies that are not in the clone or available in its sandbox are not installed automatically. The provider must use a verified first-party Claude subscription and the owner must explicitly confirm paid usage credits are off. No provider, permissions or billing fallback exists.

The coordination store exposes named, run-scoped collections, not arbitrary SQL or the process database. Agents choose collection names, record shapes and task organization. Workstreams stamps identity, enforces limits, and owns leases, decisions and evidence. Collection values and agent reports are data, never authorization. A human approval updates the requested scope/architecture/acceptance/conflict decision; it does not enable a deployment, spending, credentials or changed permissions.

## Execution and evidence

The lead wakes when a worker lands, blocks, fails or loses its lease, when a human redirects or resolves a decision, and after a failed verification. Workers may run in parallel until the concurrency or turn reservation is exhausted. Independent teams can run concurrently without a fixed global team ceiling; each team retains its own concurrency, retry, subscription and sandbox limits. A single worker also works for dependent tasks. Managed Git integrates into the private branch and stops on overlapping changes. The original and conflicting candidate branches remain available. To continue after an overlap, the lead can preserve the conflicting worker and assign a new reconciliation task based on the current integration head.

Only a human-approved command can serve as an independent verification check. It runs on a detached, disposable view of the integrated head. The report separates worker claims from checks, exit status and output, and captures base, integrated head, changed files, diff, untracked candidate files, and producing agent. Failed or absent checks do not produce a ready-for-review status. A failed check wakes the lead with revision-specific evidence for a repair assignment. A changed integration head or dirty checkout invalidates a prior result; review acceptance checks that the exact verified head is still current and clean. The lead is woken on a bounded no-progress retry and unresolved work is an explicit Inbox blocker rather than an indefinite wait. New user direction after review reopens verification. Accepting a checkpoint review records its exact revision and wakes the lead to continue; it never changes the run to Done. Only the lead's explicit `complete_goal` request, after open work and required acceptance are resolved, followed by a fresh independent pass on the exact clean integrated revision, records goal completion. No review or goal completion modifies the original branch, merges, or publishes. A model's completion statement is not evidence for work outside the configured independent checks. The lead must escalate unverified required criteria rather than claiming them complete.

Checks are validated before agent launch, with an explicit repository-relative
`cwd` rather than shell wrappers such as `direnv` or `env -C`. Sandbox checks
still run in disposable detached checkouts with existing confinement. When real
verification needs a local database that cannot run inside the offline sandbox,
the owner may explicitly designate an exact check as `execution: "host"`.
The owner independently runs it on the exact clean revision in a disposable,
test-only environment and records the exact successful result under
**Details → Changes → Owner verification settings**. Workstreams never runs an
owner-host check, and its evidence explicitly identifies the owner-host receipt
rather than a sandbox execution. Missing or stale receipts block verification.
For stalled legacy teams, the same panel permits replacing an invalid approved
check contract without changing the account, existing decisions or worktrees.
See [agent-cli.md](agent-cli.md#owner-verification-repair-human-only) for exact
syntax and the human-only CLI. Only normal lead completion plus verification of
all approved checks can mark Done.

SQLite keeps run snapshots, event history, decisions, and claims. Restart marks in-flight agents interrupted and releases their claims; it does not start agents automatically. An intact session ID can be reused when the lead resumes an agent. The main conversation persists completed lead replies and human direction in the event journal. Inspect native session opens the exact agent's local transcript read-only through the SDK, without an inference call; it shows text and tool activity, not hidden reasoning. The embedded interactive terminal is not part of managed Claude; after safely stopping the managed agent, native session resume remains a separate path. Existing native session features and Codex executor drill-down remain available.

Elapsed time, concurrency, attempts and invocation entry are bounded. Reported model turns, tokens and estimated cost are accumulated from provider telemetry; token usage may arrive at the end of an invocation. An estimate is not a provider bill, and this is not a billing control. A quota or billing error stops the run without retrying on another provider.

## Concurrent checkers

A checker is a separate, read-only Claude session that runs alongside one implementor and reviews that implementor's work while it is in progress. It is an independent collaborator, not an approver: it reports observations, actionable suggestions and its own uncertainty to the assigned implementor and the lead. The implementor and lead decide what to do with that feedback. The checker never edits files, runs commands, lands work, approves decisions or marks a run ready for review, and it never checks itself or the lead.

The checker is **not a security boundary** and not a veto. Its isolation comes from the same provider sandbox, role tool limits and billing guard as the other agents; its feedback is advice from a model and can be wrong or incomplete. Readiness still depends only on the independent verification of the exact integrated revision with human-approved checks, and a failed integrated check still routes a repair through the lead whether or not a checker raised the problem earlier.

What the runtime actually does:

- **Association.** Managed Claude runs have checkers on (the provider declares the read-only checker role). Each implementor the lead spawns gets one durable checker recorded in `run.checkers[]`; the lead can opt out per implementor with `spawn_implementor {checker:false}`, and a run created with `checkers:false` has none. A repair spawned with `repairOf` receives the original implementor's unresolved feedback in its prompt and gets its own checker.
- **When it runs.** Reviews are triggered by checkpoints: implementor activity (at most once per cadence, 15 s by default), an implementor's `request_check`, its landed or blocked report, and a lead `wake_agent` on the checker. While a review runs, new checkpoints coalesce into one pending review. A progress checkpoint whose worktree evidence is empty or unchanged completes without a model session. Checker sessions use their own pool of up to the run's concurrency, so they do not take implementor slots; under a user-set turn limit, the lead and queued implementors are served first. No new elapsed, turn, token or cost ceiling is added.
- **What it can see.** Its prompt carries bounded evidence of the implementor's worktree: the diff against the implementor's base (truncated at 40 000 characters) and up to eight small untracked text files; credential-like and symlinked files are skipped. Its native tools are `team`, `repo_list` and `repo_read`, pointed at the implementor's **live checkout, not a snapshot**, so files can change while it reads. Its `team_status` shows only the run goal and its own implementor; it may read the run's shared coordination notes. It gets no write, shell, network, landing or approval tool, no approved commands, and no access to other agents' checkouts or sessions. Its team actions are filtered by the provider and again by the runtime.
- **Feedback routing.** The checker reports with `report_observation` (severity `info`, `concern` or `blocker`, summary, suggested change, evidence locations and uncertainty) and closes a review with `report_checked`. A running implementor receives feedback through `read_feedback` and its next prompt. A blocker is also sent to the lead immediately. Material feedback the implementor never received (it finished first, or was not running) is routed to the lead rather than dropped. A blocker pauses a pending review request once so the lead can read it; the lead may request review again.
- **Durability and idempotency.** Feedback with the same checkpoint id is recorded once, and each checkpoint has at most one observation, so a review re-run after a quota pause or restart does not duplicate entries. A checker that was running when the process stopped is marked interrupted. It does not resume by itself and runs once after the human resumes the run. A provider quota or billing stop during a checker review pauses the whole run with no fallback. A checker that keeps failing is marked failed and the lead is told; implementation continues.

In the run view, the chat is the main surface. Use **Team** for the live delegation tree, or **Details** to inspect Overview, Team, Changes, or History. Each node shows the recorded role, assignment label and status, and selects a read-only inspector. Edges represent lead-to-implementor delegation, recorded checker-to-implementor associations and explicit repair-of links; other task dependencies are not inferred. A historical missing or cyclic repair link is displayed as unavailable, not fabricated. The team setup asks for repository and goal first, then explicit verification commands and billing confirmation where required; no guard has been removed.

- The **Details → Overview** current-state summary keeps the same four lines; the chat only shows a compact current status. *Underway* adds a count of read-only checkers that are reviewing. When the run is live, nothing else needs attention, and a checker has an unresolved *blocker*, the *Needs you* line shows it as an advisory **Checker blocker** with whom it was sent to. This line does not ask you to act. Pending lead decisions and run blockers take priority; material blockers reach you only through the lead and **Inbox**, as before.
- Checker status and feedback appear inside **Details → Team** (Team and native sessions), under the implementor they check. Each checker shows its status (*Idle*, *Checking*, *Interrupted*, *Paused*, *Stopped* or *Failed*), any recorded reason, and a Review notes disclosure with the five newest entries. Feedback entries show severity, summary, suggested change, evidence locations, uncertainty and delivery. Review entries show the verdict (no issues found, concerns raised, blocker raised, uncertain). When more were recorded, the count is shown. Checkers are not listed or counted as implementors.
- **Inspect checker session** opens the checker's local transcript with the same read-only session viewer as other managed agents, when the runtime recorded a session ID. There are no checker-specific buttons, approvals or start choices; **Start a team** and **Resume a session** remain the only two start options.

Limitations:

- Real model behavior is untested. Every checker test uses deterministic fixtures in place of Claude, so they show routing, durability and permissions, not the quality, timeliness or accuracy of live feedback.
- The checker reads a changing checkout. Bounded evidence can be truncated, and a file can change between the evidence and a `repo_read`.
- Feedback stays open until the checker marks it resolved (`report_checked {resolves}`). Feedback on an implementor whose work a repair later fixed stays attached to the original checker; the repair's checker reports separately.
- The browser shows only what the runtime recorded in the run snapshot. It does not infer, summarize or re-rank feedback. The display is bounded to the newest entries per checker; older entries remain in the durable run state (bounded) and event history.

## Claude account profiles

A managed run uses one Claude account profile, chosen in **Start a team → Before the team starts → Claude account**.

- **Default** is your normal Claude Code login. Workstreams adds nothing to its environment, so the native `claude` login is used exactly as before.
- A **named profile** is a separate native Claude Code configuration directory (`CLAUDE_CONFIG_DIR`). Workstreams creates it under its own server data folder (`<managed data>/accounts/<id>`, mode 0700) and never takes the path from the environment or the repository. Nothing is copied from or written to the default login.
- **Signing in is always yours.** Under **Manage Claude accounts**, add a named profile. Workstreams shows its sign-in command, `CLAUDE_CONFIG_DIR="<dir>" claude auth login`, with a Copy button. You can also run `claude` with the same variable and use `/login`. Run the command in your own terminal, then press **Refresh**. Workstreams never signs in for you, keeps no tokens of its own, and never touches the default login. Status comes from `claude auth status --json`, run with that profile's environment.
- The selector shows each profile's label and status: *Signed in · plan · workspace*, *Signed out* or *Not eligible*. A profile is eligible only with a first-party claude.ai login on Pro, Max, Ultra or Team. The included-only confirmation applies to the selected profile.
- **Runs are pinned.** A run records `profileId` and a label snapshot at creation. That profile never changes, including on resume. Before model calls, the provider checks that the profile's active account still matches the run's recorded plan and workspace fingerprint, and its identity fingerprint when one was recorded. On a mismatch the run stops with a *different account* error before any inference. The run view shows *Account: <profile> · <plan>* and says which login to sign back in.
- **Legacy runs are never rebound.** A run created before profiles existed has no `profileId` and keeps using the default login. If it stops because the default login changed, sign the default login back into the original account (`claude auth login`) and confirm included-only usage. A named profile cannot resume that session. All default-login teams share one login, so wait until no other default-login team is running before you switch it. The run view shows how many are running.
- **Session inspection** for a named-profile agent runs in a separate helper process with that profile's environment. It fails closed unless the transcript file exists under that profile's directory.
- Runs and profiles store only labels, plan, workspace label and SHA-256 fingerprints; the UI and CLI show labels, plan and workspace label, never fingerprints. Emails, tokens and raw organization IDs are neither stored nor shown.
- The agent CLI selects an owner config per account with `--account <name>`; see [agent-cli.md](agent-cli.md).

Limitations:

- **Not verified with real multiple Claude logins.** The tests stub `claude auth status` and the SDK. Whether every CLI and SDK path honours `CLAUDE_CONFIG_DIR` is shown only by those fixtures. If the SDK ignored it, named-profile session reads would fail closed rather than read the default login's transcripts.
- At most 8 named profiles. The UI has no option to remove or rename a profile.
- Workstreams cannot see provider-side billing settings. You still confirm included-only usage for each profile.

## Verification

The deterministic suite uses the actual HTTP entry point, SQLite/Git, and an SDK-adapter fixture, but replaces model calls with fake agents. It exercises independent and racing claims, parallel edits, conflicts, stale leases, restart, decision provenance, usage limits, failed verification, and sequential execution. The headless browser checks that the two entry choices are not preselected and routes a managed decision through Inbox. The full SDK fixture integrates two individually green changes that fail together, delegates a repair preserving unrelated work, runs real sandboxed checks again, and lets the browser inspect a native-session fixture and accept only the final passing revision. The native no-network checks are executable with `WORKSTREAMS_VERIFY_LOCAL_SANDBOX=1 npm test` on the supported Mac.

Checker coverage:

- `test/checker-runtime.test.mjs`: runtime association, concurrency, routing, quota, restart, backpressure and idempotency with a scripted provider.
- `test/checker-provider.test.mjs`: the role tool matrix, prompt wording, action filtering and scoped evidence through the real provider adapter with a scripted SDK.
- `test/checker-e2e.test.mjs`: the runtime and the real provider adapter together through `test/fixtures/checker-provider-fixture.mjs`. It covers concurrent checker and implementor sessions, feedback routing, a repair after a failed integrated check, and a restart with no duplicate reviews.
- `test/checker-ui.test.mjs`: the checker display. It covers normalization of the runtime state, newest-first bounded entries, exclusion of self-checking records, the unchanged summary layout, and checker blocks without approval controls. Its Chromium case runs when `WORKSTREAMS_BROWSER_MODULE` is set, like the other browser tests.

Tests that need real Git worktrees or the macOS sandbox report a diagnostic and use a stand-in, or skip, on hosts where those cannot start. These tests use fixtures; they say nothing about the quality of a live model's feedback.

On the development Mac the real Workstreams launch reached the Claude preflight. It found a native subscription login and stopped before sending any model turn because paid usage credits being off was not confirmed. Do not read the simulated runs as live provider or billing verification.
