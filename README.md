# Workstreams

Give an orchestrator a goal in a real Git checkout. It assigns tasks to executors, keeps a workstream brief, and brings decisions and completed work to Inbox. Executor sessions are available to inspect without replacing the lead conversation.

## Install and try it

You need **Node.js 22.13 or later**, npm, and Git. The live terminal workflow has been tested on macOS.

```sh
git clone https://github.com/danmurphy1217/workstreams-open.git
cd workstreams-open
npm ci
npm start
```

Open **http://127.0.0.1:4319**. To try it without an account, choose **New workstream → Try a demo without a folder**. Start work, then use **Inbox** to answer the sample decision, review the result, and mark it done. No model runs and no project files change in this demo. Run `npm test` for the automated checks.

## Start a managed Claude team

This mode is implemented and tested with local fixtures. A live subscription run on the development Mac is not verified: the installed Claude CLI authenticated, but included-only usage with paid credits off has not been confirmed. The app will not substitute a provider or use API credentials.

1. Install the Claude Code CLI and sign in with a Claude subscription. Verify that paid usage credits are off before enabling this mode.
2. Run `npm start -- --managed-claude` and confirm in the new-team form that you personally verified paid usage credits are off. The existing `WORKSTREAMS_CLAUDE_INCLUDED_ONLY_CONFIRMED=1` launch flag is also supported for explicitly confirmed setups. Neither confirmation changes account billing settings. Add `--codex-resume` or a configured `--agy-resume` to expose their existing resume flows.
3. Select **New workstream → Start a team**. Choose the repository and give the orchestrator a goal, then select **Continue**. On the verification step, enter at least one command you authorize Workstreams to run in the integration worktree. Example: `npm test`. Add multiple checks on separate lines; for arguments containing spaces, use a JSON array such as `["npm","run","test:ui"]`. The app does not interpret shell operators. **Advanced team settings** lets you change concurrency, agent count, retry limits, and optional elapsed-time, token, turn, or estimated-usage ceilings. By default the runtime does not cap productive model turns or tokens; it respects the subscription's included-only limit and bounded retries. A paused run that hit a work ceiling can be explicitly resumed without those ceilings while preserving any cost ceiling and existing subscription guards.
4. Talk to the lead in the workstream. **Inbox** lists decisions, blockers, and work ready for review. The workstream opens directly to the orchestrator conversation with a compact status and any decision that needs you. **Team** opens the live delegation tree directly; select an agent to inspect its latest report, assignment, and native session (read-only). **Details** organizes goal and usage under Overview, the same team tree under Team, verification and artifacts under Changes, and the event journal under History. **Review changes** opens the verification evidence when the work is ready. The conversation retains completed replies and your directions. Each managed agent offers a read-only native session transcript and shows its session ID and worktree; this mode does not embed an interactive terminal for them. No start choice is preselected. **Resume a session** continues to open the standalone session flow.

The managed lead coordinates work; code-writing implementors use separate worktrees. Review changes and verification output before deciding what to merge yourself. Failed required checks return to the lead for repair; only a fresh independent pass on the current clean integrated revision enables a checkpoint review. Mark reviewed & continue acknowledges that checkpoint and wakes the orchestrator; it does not finish the goal. The orchestrator requests goal completion only after the whole goal and acceptance criteria are met, and the runtime independently verifies the final clean revision before marking Done. Older accepted-only runs are labeled Reviewed (legacy) and can be explicitly continued. Runtime integration is confined to its own checkout. Workstreams does not update your branch, push, deploy, enable paid usage, or run a check the lead invented.

**Claude account profiles.** On the verification step, **Claude account** picks which login a team uses: **Default** is your normal Claude Code login, and a named profile is a separate native Claude Code config directory that you sign in yourself, in your own terminal, from **Manage Claude accounts**. Workstreams never signs in or changes the default login. Each team stays pinned to its profile, and older teams keep using the default login. Real multi-account logins are not verified yet; see [docs/managed-teams.md](docs/managed-teams.md#claude-account-profiles).

### Concurrent checkers

In a managed Claude run, each implementor gets a separate read-only **checker** session that runs alongside it, unless the lead turns it off for that implementor. The checker reviews the work in progress from a bounded diff and read-only access to the implementor's live checkout. The checkout is not a snapshot and can change while the checker reads it. The checker sends observations, suggested changes and its uncertainty to that implementor and the lead. Blockers, and feedback the implementor finished without receiving, go to the lead rather than being dropped. The checker cannot edit, run commands, land, approve or mark work ready, and it never checks itself. You keep talking to the lead; there is no new start option or approval step.

The checker is **not a security boundary** and not a veto. It uses the same sandbox, role tool limits and billing guard as other agents, and its feedback is model advice that can be wrong. Review readiness still requires the independent verification of the exact integrated revision, and a failed integrated check still goes back to the lead for repair. Checker status and its newest feedback appear under the implementor in **Details → Team**, with **Inspect checker session** for the read-only transcript. A checker blocker appears as an advisory line in the **Details → Overview** current-state summary; anything that needs you still arrives through the lead and **Inbox**. The checker tests use deterministic fixtures, so the quality of real model feedback is untested. See [docs/managed-teams.md](docs/managed-teams.md#concurrent-checkers) for details and limitations.

### Projects, policy, review and artifacts

Every managed run belongs to a durable **project** for its repository. A new run in a known repository joins that project and receives a bounded handoff (recent runs, decisions, routines) as untrusted context. The run view shows the project name; the coordinator (lead) stays your main contact.

- **Command policy:** checks approved once in a project's policy are added to each new run in that project without asking again. Expanding a policy needs a human approval from this app (`/api/projects/:id/policy/...`); agents can never approve. Shells, network tools, credentials and push/publish/deploy/merge are always denied. An allowed command still runs only through the existing sandbox, role and billing guards.
- **Repository principles:** committed `PRODUCT.md`, `DESIGN.md`, `SECURITY.md` (root or `docs/`) and scoped verify instructions are pinned at the run's base revision and given to agents as untrusted data. They cannot add commands.
- **Objectives:** a run created with an `objective` (metric, direction, target and an approved check) is measured at its base and at each verified revision, and keeps iterating until the target is met or a real blocker appears.
- **Review recommendation:** after the exact integrated revision is verified, its check results become steward evidence and a recommendation appears under **Review recommendation**. Remote review actions are off by default. Only an in-memory mock connector is wired, and sending anything needs a human to enable the action and approve it for that exact revision.
- **Artifacts:** reports, SVG diagrams, HTML and MP4/WebM files landed under an `artifacts/` folder are copied out of the worktree, linked to their revision, and listed under **Artifacts**. HTML previews run in a sandboxed iframe without same-origin access.
- **Message ingress** is disabled by default. See [docs/linux-service.md](docs/linux-service.md) for the optional loopback, token-authenticated setup and a user-level service unit.

See [docs/boris-operating-model.md](docs/boris-operating-model.md) for what is implemented and tested, what is not verified, and what you need to set up yourself.

## Drive Workstreams from a CLI agent

The `workstreams` CLI (`workstreams-cli.mjs`) lets a local CLI agent start a managed team for a goal, report the run URL, monitor progress and pass decisions and blockers on to you. A human first runs `workstreams configure --from-run <id>` once. The agent skill in `skills/workstreams` tells agents how to use the CLI safely. See [docs/agent-cli.md](docs/agent-cli.md) for install, port (`WORKSTREAMS_PORT`), commands and exit codes.

## Start a Codex team

Install the Codex CLI and sign in with ChatGPT. Start Workstreams with `npm start -- --codex-resume`, then select **New workstream → Start a team**. Pick a committed Git repository and describe the result. Workstreams starts a separate worktree and routes you to the lead. The lead runs read-only; executor tasks run one at a time in that worktree with writes scoped to the checkout. Workstreams defaults to included-only usage. Teams can explicitly opt into using existing Codex credits at creation; account billing rules still apply. External MCP tools are disabled for team processes. Workstreams does not switch providers on failure.

Use **Inbox** for decisions and review, and **Executors → Open native executor session** to inspect a released Codex session. A request for a scope change is not automatically approved. Workstreams does not merge or publish. In team mode, the only other start choice is **Resume a session**. Standalone and terminal tools remain available when running Workstreams without team mode.

## Open a standalone Antigravity CLI

1. Install the Antigravity CLI (`agy`) and sign in inside the CLI. Confirm that **Use AI Credits** is off. Workstreams starts its process with paid-credit fallback disabled; it does not sign in or change account billing for you.
2. From the Workstreams checkout, start the app:

   ```sh
   WORKSTREAMS_AGY_INCLUDED_USAGE_CONFIRMED=1 npm start -- --agy-resume
   ```

3. Open **New workstream → Open a standalone CLI**. Pick your repo. Choose a **new worktree** for parallel work; the new checkout starts from the selected commit and leaves your unstaged and staged changes where they are. Choose the **existing checkout** to work in that directory instead.
4. Click **Open native CLI** and give the agent your task. Native delegation uses Antigravity’s own team tools and permissions, not a Workstreams-managed read-only lead. Open additional workstreams for other tasks.
5. For a trusted task, optionally check **Dangerous mode: skip tool approvals** when creating or resuming an Antigravity workstream. It starts that native CLI with Antigravity’s own permission-skip flag. It stays off by default and does not change Plan previews, other providers, or running terminals. Start or resume a workstream with the option checked to use it; prefer a separate worktree, and remember that a worktree is not a security sandbox.
6. Use **Inbox** for interactive prompts, tool approvals, and replies. Open the card to go straight to the correct terminal. A completed approval clears without clearing other cards. “Reply ready” means the CLI is waiting for your next message; it does not necessarily mean the agent is blocked. A reply card clears when you submit another message or the session exits. The Inbox does not inspect reply text or auto-approve anything.
7. Open **Review workspace changes** to inspect Git status and tracked changes. Untracked files appear in status; inspect them separately. Workstreams does not run your project’s tests, commit, or merge automatically.

## Resume or connect a terminal

- **Saved Antigravity conversation:** Exit that conversation in its original terminal, then choose **Resume a saved CLI conversation**, the exact original folder, and the saved conversation. Click **Open native CLI**. Workstreams does not prepend commands or start an unrelated session on failure. Availability depends on what your installed CLI exposes; desktop-created sessions may not be listed.
- **Already running in tmux or cmux:** You can mirror terminal output from a supported pane and stage text for manual submission. This does not attach to arbitrary Terminal/iTerm windows or import a transcript.
- **Claude Code and Codex:** Saved conversation previews are experimental and restricted; they are not full live terminal parity. To enable the read-only Codex preview, run `npm start -- --codex-resume`. It requires native ChatGPT sign-in and confirmed remaining included usage with no paid credits enabled.
- **Legacy sequential Claude mode:** `WORKSTREAMS_SUBSCRIPTION_CONFIRMED=1 npm start -- --live` requires a native Claude subscription login and you must confirm paid usage credits are off. This path is not verified end to end against a real account. Do not use it on an important checkout.

## Local data and troubleshooting

The app listens only on `127.0.0.1`. The default is local-only. For optional access from your own phone over a private Tailscale network, see [Private Tailscale access](docs/tailscale-serve.md). Chat, workstream records, and generated worktrees live under `.local/` by default (override with `WORKSTREAMS_DATA`). Managed projects, policies, steward state and the artifact index share `managed/teams.sqlite`; artifact files live in `managed/artifacts/`, outside every worktree. Your provider CLI still sends model requests to its provider. Browser reloads can reconnect to a running native terminal; restarting the server can end it. Exit active sessions before a server restart, then resume the saved conversation if needed.

- **Port in use:** Start on another port, e.g. `PORT=4320 npm start`, and open the printed URL.
- **CLI not offered:** Check `agy --version` and ensure it is on the same PATH as the process running Workstreams. Check the launch flag and subscription confirmation above.
- **Saved session not listed:** Choose its original folder and exit the original CLI conversation. Workstreams cannot take over an arbitrary live terminal or import a browser chat.
- **Native terminal won't start:** Reinstall with `npm ci` rather than skipping install scripts. Check that the CLI can run normally outside Workstreams.
- **Two apps from two worktrees:** Workstreams isolates Git checkouts, not application ports or databases. Configure those separately.

[MIT License](LICENSE)
