# Workstreams

Run and review several local coding sessions from one browser tab. Pick a repository, give each task its own Git worktree, and use the Inbox to find sessions that need your attention.

**Early release.** The main live path is the native Antigravity CLI. Workstreams shows requests for input, tool approvals, and reply-ready signals in the Inbox. Read the actual reply and respond in the native terminal. The no-account demo shows a separate lead-and-executor workflow; it is not how the live Antigravity path works.

## Install and try it

You need **Node.js 22 or later**, npm, and Git. The live terminal workflow has been tested on macOS.

```sh
git clone https://github.com/danmurphy1217/workstreams-open.git
cd workstreams-open
npm ci
npm start
```

Open **http://127.0.0.1:4319**. To try it without an account, choose **New workstream → Try a demo without a folder**. Start work, then use **Inbox** to answer the sample decision, review the result, and mark it done. No model runs and no project files change in this demo. Run `npm test` for the automated checks.

## Do real work

1. Install the Antigravity CLI (`agy`) and sign in inside the CLI. Confirm that **Use AI Credits** is off. Workstreams starts its process with paid-credit fallback disabled; it does not sign in or change account billing for you.
2. From the Workstreams checkout, start the app:

   ```sh
   WORKSTREAMS_AGY_INCLUDED_USAGE_CONFIRMED=1 npm start -- --agy-resume
   ```

3. Open **New workstream → Start a real CLI workstream**. Pick your repo. Choose a **new worktree** for parallel work; the new checkout starts from the selected commit and leaves your unstaged and staged changes where they are. Choose the **existing checkout** to work in that directory instead.
4. Click **Open native CLI** and give the agent your task. Native delegation uses Antigravity’s own team tools and permissions, not a Workstreams-managed read-only lead. Open additional workstreams for other tasks.
5. For a trusted task, optionally check **Dangerous mode: skip tool approvals** when creating or resuming an Antigravity workstream. It starts that native CLI with Antigravity’s own permission-skip flag. It stays off by default and does not change Plan previews, other providers, or running terminals. Start or resume a workstream with the option checked to use it; prefer a separate worktree, and remember that a worktree is not a security sandbox.
6. Use **Inbox** for interactive prompts, tool approvals, and replies. Open the card to go straight to the correct terminal. A completed approval clears without clearing other cards. “Reply ready” means the CLI is waiting for your next message; it does not necessarily mean the agent is blocked. A reply card clears when you submit another message or the session exits. The Inbox does not inspect reply text or auto-approve anything.
7. Open **Review workspace changes** to inspect Git status and tracked changes. Untracked files appear in status; inspect them separately. Workstreams does not run your project’s tests, commit, or merge automatically.

## Resume or connect a terminal

- **Saved Antigravity conversation:** Exit that conversation in its original terminal, then choose **Resume a saved CLI conversation**, the exact original folder, and the saved conversation. Click **Open native CLI**. Workstreams does not prepend commands or start an unrelated session on failure. Availability depends on what your installed CLI exposes; desktop-created sessions may not be listed.
- **Already running in tmux or cmux:** You can mirror terminal output from a supported pane and stage text for manual submission. This does not attach to arbitrary Terminal/iTerm windows or import a transcript.
- **Claude Code and Codex:** Saved conversation previews are experimental and restricted; they are not full live terminal parity. To enable the read-only Codex preview, run `npm start -- --codex-resume`. It requires native ChatGPT sign-in and confirmed remaining included usage with no paid credits enabled.
- **Experimental managed lead and executor (Claude Code):** `WORKSTREAMS_SUBSCRIPTION_CONFIRMED=1 npm start -- --live` requires a native Claude subscription login and you must confirm paid usage credits are off. This path is not verified end to end against a real account. Do not use it on an important checkout.

## Local data and troubleshooting

The app listens only on `127.0.0.1`. Keep it local. Chat, workstream records, and generated worktrees live under `.local/` by default (override with `WORKSTREAMS_DATA`). Your provider CLI still sends model requests to its provider. Browser reloads can reconnect to a running native terminal; restarting the server can end it. Exit active sessions before a server restart, then resume the saved conversation if needed.

- **Port in use:** Start on another port, e.g. `PORT=4320 npm start`, and open the printed URL.
- **CLI not offered:** Check `agy --version` and ensure it is on the same PATH as the process running Workstreams. Check the launch flag and subscription confirmation above.
- **Saved session not listed:** Choose its original folder and exit the original CLI conversation. Workstreams cannot take over an arbitrary live terminal or import a browser chat.
- **Native terminal won't start:** Reinstall with `npm ci` rather than skipping install scripts. Check that the CLI can run normally outside Workstreams.
- **Two apps from two worktrees:** Workstreams isolates Git checkouts, not application ports or databases. Configure those separately.

[MIT License](LICENSE)
