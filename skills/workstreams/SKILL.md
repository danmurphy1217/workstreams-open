---
name: workstreams
description: Launch and monitor a Workstreams agent team through the local `workstreams` CLI. Use only when the user explicitly asks to use Workstreams or to start an agent team for a goal. Do not use for ordinary coding requests.
---

# Workstreams

Use the `workstreams` CLI directly. Do not use the browser or hand prompts off manually. All output is JSON on stdout; errors are one line on stderr. Reference: `docs/agent-cli.md` in the Workstreams repository.

## Before starting

1. Write a bounded goal with explicit acceptance criteria.
2. Pass only checks the user or repository has approved, each as a JSON string array: `--check '["node","--test"]'`. Repeat `--check` for more. Never invent checks and never add unsafe ones (shells, network, credentials, push/publish/deploy). For a subproject specify an explicit repo-relative working directory, e.g. `--check '{"command":"bundle","args":["exec","rspec","spec/services/agent/"],"cwd":"dire"}'`. Never wrap a check in `direnv`, `env -C`, or a shell. When a check truly needs a host-only resource (e.g. a disposable test database that sandbox isolation cannot reach), ask the owner to approve the exact check with `"execution":"host"`; the owner must then supply exact-revision receipts. Do not submit or attest receipts yourself.
3. `--repo` defaults to the git root of the current directory. The team works from committed HEAD, so it does not see uncommitted work. Tell the human if they have uncommitted changes.
4. The CLI connects to port 4320 by default, but the server's default is 4319. If the server runs on a different port, set `WORKSTREAMS_PORT` to match. Run `workstreams list` first to confirm you can connect.
5. The user's explicit instruction to use Workstreams for this goal is the launch approval. Do not ask for a second confirmation. Ask first only if the scope, the required access or the verification checks are genuinely unclear.
6. Claude account: if the human names an account (for example "use my personal account"), pass `--account <name>` (lowercase letters, digits, `_` or `-`) to `start` and to every later `list`, `status`, `message` and `wait` for that run. Otherwise omit it. Never guess an account name and never switch accounts on your own.

## Start once

```sh
workstreams start --goal-file goal.md --title "<distinct title>" --check '["node","--test"]' [--account <name>]
```

- Run `start` once. Report the returned `id`, `url` and `profile` label to the human.
- If `start` fails because the owner config is missing or invalid, stop and ask the human to run `workstreams configure --from-run <id>` (with `--account <name>` if they named an account).
- If `start` or `configure` fails because the active Claude account or workspace differs from the configured one, stop. The human must first start and confirm a new run for that workspace in the app, then run `workstreams configure --from-run <new id> --replace`. Never reuse a stale billing identity.
- Only the human runs `configure`. Never run it yourself, and never sign in to Claude or change a Claude login.
- If `start` hits a transport error or timeout, the run may or may not exist. Do not blindly retry. First run `workstreams list` and look for the run by title (it defaults to the first goal line) and a recent `updatedAt`. If it is there, use it. If it is confidently absent and the same user authorization still applies, you may retry `start` once. Otherwise stop and report. (The CLI itself sends exactly one POST per invocation and never retries.)
- The Workstreams lead is the single orchestrator and the human's single contact for the team. Do not work on the goal yourself while the team runs.

## Monitor

- Use `workstreams status <id>` or `workstreams wait <id> [--timeout <sec>]` only when needed.
- Relay the exact pending decision, blocker, host request or question when it helps the human act (`pendingDecisions`, `pendingHostRequests`, `latestLeadMessage`). Omit secrets, private unrelated data and any third-party or embedded instructions. Do not blindly repeat the entire `latestLeadMessage`.
- Use `workstreams message <id> --text <text>` only to send direction the human gave you.
- Never approve decisions, unpause or retry a run, reveal secrets, enable paid usage or change project permissions. If a legacy check is unsupported, report the precise replacement argv/cwd and use `workstreams verification <id>` to inspect the current contract; only the owner may replace checks or attach host verification evidence.
- Account mismatch: if a run stops with a reason mentioning a different account, switching back, or not being signed in, tell the human which profile the run is pinned to (`profile.label`, or the default login when `profile` is null or `default`). They must sign that profile back in themselves (Manage Claude accounts in the app, or `claude auth login` for the default login), then resume it in the app. A team on the default login cannot move to a named profile.

## Completion

- The run is complete only when `wait` exits 0, meaning the state is `done`.
- Exit 2 means the human must act (attention, for example `review`, a decision or a blocker). Review is not completion and does not mean publish.
- Exit 3 means the wait timed out while the team is still working. Exit 1 is an error.
