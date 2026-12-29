# Running Workstreams on a Linux host

This page explains how to run Workstreams by itself on a Linux machine you control, as a
**user-level** systemd service. Nothing here runs automatically. Workstreams never installs,
enables or starts a service, opens a firewall port or sets up remote hosts by itself. You do
each step below yourself.

## Security model

- The server listens on `127.0.0.1` only. The host is hard-coded in `server.mjs`, and requests
  whose `Host` header is not `127.0.0.1:<port>` are rejected. `projects.mjs` also provides
  `assertLoopbackBind()`, which refuses wildcard (`0.0.0.0`, `::`) and public bind addresses.
- To reach the server from another machine, use an **SSH tunnel**. Do not use a reverse proxy,
  a public port or `0.0.0.0`.
- Data is stored under `WORKSTREAMS_DATA` (by default `.local/` in the checkout), in
  directories with mode `0700` and SQLite files with mode `0600`. Startup schema changes only
  add new tables (`CREATE ... IF NOT EXISTS`). They do not drop or rewrite existing runs,
  events, routines or coordination records.
- Message ingress is **off by default** (see below).

## 1. Install (manual)

```sh
# As your normal (non-root) user. Requires Node.js >= 22.13.
git clone <your-repo-url> ~/workstreams      # or copy an existing checkout
cd ~/workstreams
npm ci                                       # installs SDK / terminal dependencies
mkdir -p ~/.local/share/workstreams && chmod 700 ~/.local/share/workstreams
```

## 2. Start in the foreground (first run)

```sh
cd ~/workstreams
WORKSTREAMS_DATA=~/.local/share/workstreams PORT=4319 node server.mjs --managed-claude
# -> Workstreams · ... · http://127.0.0.1:4319
```

Managed runs use your existing Claude subscription login on this host. If you have confirmed
that you want included usage only, set `WORKSTREAMS_CLAUDE_INCLUDED_ONLY_CONFIRMED=1` yourself.
Workstreams never sets this variable for you.

Press Ctrl-C to stop. On SIGTERM or SIGINT the server stops routine ticks, closes the store and
exits. Runs that were in progress are marked `paused` when the server restarts. Projects keep a
paused run as their coordinator until you resume or stop it. Runs that have ended are released,
and the next run receives a handoff summary.

## 3. Optional: user-level systemd unit

Save the following as `~/.config/systemd/user/workstreams.service`. This is an **example**.
Review the paths before you use it.

```ini
[Unit]
Description=Workstreams (loopback only)
After=network.target

[Service]
Type=simple
WorkingDirectory=%h/workstreams
Environment=WORKSTREAMS_DATA=%h/.local/share/workstreams
Environment=PORT=4319
# Uncomment only after you have decided this yourself:
# Environment=WORKSTREAMS_CLAUDE_INCLUDED_ONLY_CONFIRMED=1
ExecStart=/usr/bin/env node server.mjs --managed-claude
Restart=on-failure
RestartSec=10
KillSignal=SIGTERM
TimeoutStopSec=30
UMask=0077
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=default.target
```

Manage the service yourself:

```sh
systemctl --user daemon-reload
systemctl --user start workstreams        # start now (does not enable at boot)
systemctl --user status workstreams
journalctl --user -u workstreams -f       # logs
systemctl --user stop workstreams
```

Enabling at login or boot is a separate, explicit step. It is only needed if you want the
service to start on its own:

```sh
systemctl --user enable workstreams       # start when you log in
loginctl enable-linger "$USER"            # optional: keep user services running without a login session
```

Undo either step with `systemctl --user disable workstreams` or `loginctl disable-linger "$USER"`.

## 4. Remote access through an SSH tunnel

From your laptop:

```sh
ssh -N -L 4319:127.0.0.1:4319 you@your-linux-host
# then open http://127.0.0.1:4319 in your local browser
```

Keep the local port the same as the remote one (4319 → 4319). The server checks that the
`Host` header is `127.0.0.1:<its port>`.

## 5. Optional authenticated message ingress (disabled by default)

`projects.mjs` includes an ingress handler that turns authenticated messages into Inbox intake
items for a project. Each message needs an idempotency key, and duplicates are ignored. It has
these properties:

- Disabled unless **both** `WORKSTREAMS_INGRESS=1` and `WORKSTREAMS_INGRESS_TOKEN_SHA256`
  (the 64-hex SHA-256 of a token of 32 or more characters) are set. The token itself is never
  stored.
- Loopback peers only. The bearer token is compared in constant time. The body is limited to
  16 KiB, extra fields are rejected and the number of pending messages per project is capped.
- Messages are untrusted text. They appear in the Inbox, where you accept or dismiss them. They
  never approve, run commands or start runs on their own.

```sh
TOKEN=$(head -c 32 /dev/urandom | base64 | tr -d '\n')
printf %s "$TOKEN" | sha256sum | cut -d' ' -f1   # put this value in WORKSTREAMS_INGRESS_TOKEN_SHA256
```

Status: the ingress and project modules are implemented and tested in
`test/boris-projects.test.mjs`. They are connected to `server.mjs` in a separate step. Until
that step lands, the server does not handle `/api/ingress/...` requests. When the endpoint is
connected, a remote sender (for example, a chat bridge you run yourself) reaches it through the
same SSH tunnel:

```sh
curl -sS -X POST http://127.0.0.1:4319/api/ingress/projects/<project-id>/messages \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: msg-0001' -d '{"text":"CI is red on main","source":"my-bridge"}'
```

## What has not been verified here

This page has not been tested on a real Linux host, under real systemd, with a real SSH tunnel
or with a real chat connector. Only the dependency-free unit tests in
`test/boris-projects.test.mjs` have been run.
