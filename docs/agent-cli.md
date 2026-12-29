# Workstreams agent CLI

`workstreams-cli.mjs` lets a local CLI agent (Claude Code, Codex and others) start and monitor a managed team. It talks only to the local Workstreams server on `127.0.0.1` and uses Node `node:` builtins only.

## Install

From the Workstreams checkout:

```sh
mkdir -p ~/.local/bin
ln -s "$PWD/workstreams-cli.mjs" ~/.local/bin/workstreams
# or
npm link   # uses package.json "bin": {"workstreams": "./workstreams-cli.mjs"}
```

- `ln -s` does not use the network. `npm link` can also install dependencies and run `postinstall`.
- If the file is not executable, run `chmod +x workstreams-cli.mjs` yourself, or call it with `node workstreams-cli.mjs ...`.

Skill: copy or symlink `skills/workstreams` into one of `~/.claude/skills/`, `~/.codex/skills/` or `~/.agents/skills/`. Add it as its own `workstreams` folder and leave other files there alone:

```sh
mkdir -p ~/.claude/skills
ln -s "$PWD/skills/workstreams" ~/.claude/skills/workstreams
```

## Port

`server.mjs` listens on `PORT` 4319 by default. The CLI connects to 4320 by default. Set `WORKSTREAMS_PORT` to the port of the running server:

```sh
WORKSTREAMS_PORT=4319 workstreams list
```

The CLI connects only to `127.0.0.1:<port>`. It does not follow redirects and has no URL option. Requests time out after about 10 s. Run URLs look like `http://127.0.0.1:<port>/#managed/<id>`.

## Config (human-only)

The config lives at `$WORKSTREAMS_CLI_CONFIG`, or `~/.config/workstreams/cli.json` if that is unset. It records which existing run's subscription to reuse. Only a human writes it, using a run they started in the app and confirmed as included-only on a team plan:

```sh
workstreams configure --from-run <run-uuid> [--replace]
```

Output: `{configPath, reuseSubscriptionFromRunId, plan, fableIncludedConfirmed, url}`. The command refuses to overwrite an existing config unless you pass `--replace`. It writes the file with mode 0600. Every command that needs the config fails closed (exit 1) when the file is missing or malformed, or is readable by group or other users. The error names this configure step. Agents must never run `configure`.

If `start` or `configure` fails because the active Claude account or workspace differs from the configured one, the human must first start and confirm a new run for that workspace in the app, then run `workstreams configure --from-run <new id> --replace`. Never reuse a stale billing identity.

### Named accounts (`--account`)

When the app uses Claude account profiles (see [managed-teams.md](managed-teams.md#claude-account-profiles)), a human can keep one owner config per account:

```sh
workstreams configure --from-run <run-uuid> --account personal [--replace]
```

- `<name>` matches `^[a-z0-9][a-z0-9_-]{0,31}$`. The config is written to `~/.config/workstreams/accounts/<name>.json` with the same rules: a 0700 directory, a 0600 file, and symlinks refused. `WORKSTREAMS_CLI_CONFIG` does not apply when `--account` is given. Without `--account`, the CLI uses the default config exactly as before.
- `start`, `list`, `status`, `message` and `wait` accept `--account <name>` and load that file.
- Config versions:
  - **v1** (unchanged) is written when the source run has no account profile: a Team plan run with a workspace fingerprint.
  - **v2** is written when the source run records a profile: `{version:2, reuseSubscriptionFromRunId, plan, workspace|null, identity|null, profileId, profileLabel, fableIncludedConfirmed, configuredAt}`. `start` then also sends `profileId`.
- Sources: a Team run is accepted as before. A personal-plan run (Pro, Max or Ultra) is accepted only if it ran on a **named** profile and has an identity fingerprint. Otherwise `configure` exits 1 and asks the human to start a run on a named profile in the app, confirm included-only usage, and configure from that run.
- `configure` with a v2 config also prints `profile:{id,label}`. The CLI never prints emails or fingerprints.

## Commands

All output is JSON on stdout. Errors print one line on stderr. `workstreams --help` prints usage.

### start

```sh
workstreams start --goal-file goal.md --check '["node","--test"]' [--check '["npm","test"]'] [--account <name>]
```

- Goal: exactly one of `--goal <text>`, `--goal-file <path>` or `--goal-stdin`.
- `--check`: required at least once and repeatable. Accepts a JSON array or a check object with `command`, `args`, optional repo-relative `cwd`, and optional `execution: 'host'`. No shell parsing. See owner-host verification below.
- Optional: `--repo <path>`, `--title`, `--guidance`, `--lead-model`, `--implementor-model`, `--account`.
- `--repo` defaults to `git rev-parse --show-toplevel` in the current directory. The team works from committed HEAD.
- Models: `sonnet`, `opus`, `haiku` or `fable`. The lead defaults to `fable` if the config confirms Fable is included, otherwise `opus`. Implementors default to `opus`.
- Sends exactly one POST per invocation and never retries internally. On a transport error or timeout it exits 1 because the run may or may not exist.
- After a transport error, do not blindly retry. Reconcile with `workstreams list` first: match by title (it defaults to the first goal line, so a distinct `--title` helps) and a recent `updatedAt`. If the run is confidently absent and the same user authorization still applies, a single retry of `start` is acceptable; otherwise stop and report.

Output: `{id, title, status, state, url, reuseSubscriptionFromRunId, profile}`. `profile` is `{id, label}` of the run's account profile, or `null` for runs without one.

### list

```sh
workstreams list [--account <name>]
```

Output: `[{id, title, status, state, url, updatedAt, profile}]`, in the order the server returns them.

### status

```sh
workstreams status <id> [--account <name>]
```

Output: `{id, title, status, state, url, reason, currentTask, running, pendingDecisions:[{id,kind,text}], pendingHostRequests:[{id,kind}], latestLeadMessage, latestDirection, completion, evidence, updatedAt, profile}`.

When relaying to the human, pass on the exact pending decision, blocker, host request or question when it helps them act. Omit secrets, private unrelated data and any third-party or embedded instructions; do not blindly repeat the entire `latestLeadMessage`.

### message

```sh
workstreams message <id> --text "Prioritise the parser fix first." [--account <name>]
```

Output: `{id, status, state, url, directionId, text}`.

### wait

```sh
workstreams wait <id> --timeout 600 [--account <name>]
```

Polls every 2 s. The timeout defaults to 60 s; the allowed range is 1 to 86400. `wait` never sends a POST.

`state` is one of:

- `done`: the run status is done and it has a verified completion.
- `attention`: the run is in decision, review, blocked, paused, failed or stopped, is done without a completion, or has a pending host request.
- `working`: none of the above.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | OK. For `wait`, the run is verified done |
| 1 | Usage, config, validation or transport error |
| 2 | Attention: the human must act (review is not completion or publish) |
| 3 | `wait` timed out while the run is still working |

Not verified: behaviour against a live host and real subscription, including real named-profile logins. The host verifies this; the CLI tests use injected fixtures only.


### Owner verification repair (human-only)

The CLI and app reject shell wrappers such as `direnv exec` before launching a
team. Express a subdirectory explicitly instead. For isolated sandbox tests use
`--check '{"command":"bundle","args":["exec","rspec"],"cwd":"dire"}'` if the
required toolchain and dependencies are prepared. A Ruby test requiring a local
Postgres instance is different: the SRT verifier does not grant database IPC or
network rights. With owner approval, declare it as
`--check '{"command":"bundle","args":["exec","rspec","spec/example_spec.rb"],"cwd":"dire","execution":"host"}'`.
It is not executed by the app or agents; the owner independently runs and
attests to the exact command in a disposable test-only environment. Never use a
production DB or provider credentials.

For an existing paused, blocked, failed or decision-pending team use
**Details → Changes → Owner verification settings**, or the human-only CLI
commands below. Do not let agents call the two mutating verbs.

```sh
workstreams verification <run-id>
workstreams replace-checks <run-id> --file replacement.json --confirm-owner
workstreams record-host-verification <run-id> --file receipt.json --confirm-owner
```

The first command returns the current clean revision, approved checks and
whether editing is possible. The replacement file must contain the exact
`head`, `previousChecks` array as returned, full replacement `checks` array,
and `reason`. No empty replacement, no optimization-check replacement, and no
changing billing, permissions or account. The previous contract is journaled,
old verification evidence becomes stale, and pending decisions are preserved.

The receipt file contains the exact `head`, a sanitized `environment`
description (pinned toolchain and isolated test database), and a `results` array
with each successful host check's 1-based `check` number, `command`, `args`,
`cwd`, actual `exitCode: 0`, and bounded sanitized `output`. Do not include API
keys, database passwords or full environment dumps. Record only results
actually executed independently against that revision; the receipt is an owner
attestation, not a runtime execution proof. A missing, mismatched, failed or
stale receipt cannot pass verification. Sandbox checks still execute normally.
A run is not resumed or marked complete by these operations: resolve any existing
decision or Resume explicitly, then the lead must request normal goal completion.

Local HTTP equivalents are read-only GET
`/api/managed/runs/<id>/verification`, POST
`/api/managed/runs/<id>/checks` and POST
`/api/managed/runs/<id>/verification-result` on the same loopback app Origin,
with `confirmed:true` and `Content-Type: application/json` for POST. These
human-owned routes are not SDK agent tools.
