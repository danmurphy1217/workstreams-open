# Running Workstreams on an authorized existing Linux host

This is **not a deployment**, and nothing here provisions anything. It explains how to run
Workstreams yourself on a Linux machine you already control and are authorized to use, with
the same managed-Claude guards as on a laptop. No public endpoint is created.

## Requirements

- An existing Linux host that you are authorized to use. Workstreams does not create,
  rent or configure hosts.
- Bubblewrap at a fixed system path (`/usr/bin/bwrap`, `/usr/local/bin/bwrap` or `/bin/bwrap`).
- Optionally `/usr/bin/unshare` (util-linux). It is used only by the second isolation strategy
  below, and only together with `/usr/bin/bwrap` at exactly those paths.
- Unprivileged user namespaces enabled, so that `bwrap --unshare-all` (or
  `unshare --user --map-root-user --net`) works for a normal user. On some distros this needs
  `kernel.unprivileged_userns_clone=1` or an AppArmor userns profile. Ask the host administrator;
  Workstreams never changes kernel, AppArmor or permission settings.
- Node installed at an **approved location** (see below).
- Claude Code installed and signed in to a first-party Pro, Max or Ultra subscription
  (included-only usage, same preflight as local).

## Approved Node location (no broad mounts)

Inside bubblewrap only fixed system trees (`/usr`, `/bin`, `/sbin`, `/lib*`, a few `/etc` files),
the checkout and a per-call scratch directory are mounted. The Node toolchain is added read-only
only if the real path of the running `node` is `<tree>/bin/node` and `<tree>` is either:

- `/usr` or `/usr/local` (already covered by the `/usr` mount; nothing extra is mounted), or
- a **versioned** toolchain directory, for example `~/.nvm/versions/node/v22.11.0`,
  `~/.volta/tools/image/node/22.11.0`, `~/.asdf/installs/nodejs/22.11.0`,
  `~/.local/share/mise/installs/node/22.11.0` or `/opt/node-v22.11.0-linux-x64`.
  Only that one directory is mounted.

Anything else (for example `~/bin/node`, `~/node/bin/node`, `/bin/node`, or a tree that is `/`,
the home directory or a parent of it) is refused with `workspace_sandbox_unavailable` and the
message "The Node executable is not inside an approved versioned toolchain…". The home directory
is never mounted. The checkout and scratch directories are also refused if they are `/`, the home
directory or a parent of it. These rules are identical for both isolation strategies. Install
Node via your distro, nvm, volta, asdf/mise or an official versioned tarball if you see this
error. (Layouts like fnm's `…/node-versions/vX/installation` are not currently recognized and
are refused.)

## Isolation strategies (Linux)

`managed-sandbox.mjs` has exactly one command constructor (`linuxSandboxCommand`). It is used
by the confinement probe, `verifyManagedShell`, sandboxed workspace file operations and approved
commands (`runManagedShell`), so what is probed is what runs. Two strategies exist and are tried
in this fixed order:

1. **`direct`**: `bwrap --unshare-all --die-with-parent --new-session --clearenv …`. Bubblewrap
   creates the user, pid, ipc, uts, cgroup and network namespaces itself.
2. **`unshare`** (tried **only if the `direct` probe failed**, for example with
   `bwrap: loopback: Failed to create NETLINK_ROUTE socket: Operation not permitted`):

   ```
   /usr/bin/unshare --user --map-root-user --net -- \
     /usr/bin/bwrap --unshare-all --share-net --die-with-parent --new-session --clearenv …
   ```

   The outer `unshare` creates a **fresh** user and network namespace; bwrap's `--share-net`
   then keeps *that* new namespace instead of creating another one. This is safe only because
   of the wrapper: `--share-net` is never emitted without the exact `/usr/bin/unshare --user
   --map-root-user --net --` prefix, the host network is never shared, and the strategy is
   refused unless the binaries are exactly `/usr/bin/unshare` and `/usr/bin/bwrap` (no `PATH`
   lookup, no other locations). In this strategy loopback may stay down inside the sandbox; that
   only removes connectivity.

All other bwrap arguments (read-only system mounts, approved node tree, checkout/scratch as the
only writable binds, secret masks, `--clearenv`, fixed env) are identical in both strategies.

## Fail-closed isolation

On Linux, `managed-claude.mjs` calls `preflightLinuxIsolation` (from `managed-sandbox.mjs`)
in every preflight (**before every Claude prompt**; the result is not cached) **and before
every approved command**. The default probe (`runConfinementProbe` → `selectLinuxStrategy`)
reads the host's network namespace identity (`readlink /proc/self/ns/net`), then runs the
strategy's real command and verifies, both inside the sandbox script and again on the host side
from its output, that:

- node runs, a write inside the checkout succeeds,
- an outside host file cannot be read from the sandbox and its host identity and bytes remain unchanged after an attempted write (a shadow path inside the private tmpfs is not a host write),
- the sandbox's `/proc/self/ns/net` identity is readable and **differs from the host's**,
- `/proc/net/dev` lists **only `lo`**.

If the `direct` probe passes, it is used. Otherwise the `unshare` strategy is probed (only when
both fixed binaries are present). If bwrap is missing, the host namespace identity cannot be read,
the node location is not approved, both strategies fail, or the probe returns anything but
`{ok:true}`, the call is refused with a reason naming each strategy's failure
(code `workspace_sandbox_unavailable`). No prompt is sent, nothing runs unsandboxed, there is
no fallback to an unconfined command, and no host configuration is changed. The last verified
strategy is remembered only between successful probes in the same process; any failed probe
clears it. Approved commands run only as exact user-approved command/argument pairs.

## Network exposure: loopback only, reached through SSH

- `server.mjs` has exactly one listener and it is hard-coded to `127.0.0.1`
  (`PORT` env, default `4319`). Requests whose `Host` header is not exactly
  `127.0.0.1:<port>` are rejected (DNS-rebinding guard), and POSTs also require a matching
  `Origin`. No cloud module (`managed-claude`, `managed-sandbox`, `routines`, `managed-store`,
  `managed-runtime`) opens a listener; a test enforces this.
- `validateLoopbackBind` / `assertLoopbackHost` in `managed-sandbox.mjs` accept only literal
  loopback addresses (`127.0.0.0/8`, `::1`). The hostname `localhost` is deliberately rejected
  because `/etc/hosts` can redirect it; the server does not use it. Never bind `0.0.0.0`, `::`
  or a public address. Do not add a reverse proxy, port forward or firewall opening.
- Reach it from your own machine with an SSH local forward. **Use the same port number on both
  sides**, because the server checks the `Host` header:

  ```sh
  # on the host (in tmux/screen or a user service)
  WORKSTREAMS_DATA=$HOME/.local/state/workstreams PORT=4319 node server.mjs --managed-claude
  # on your machine
  ssh -N -L 127.0.0.1:4319:127.0.0.1:4319 you@your-existing-host
  ```

  Then open `http://127.0.0.1:4319` locally (not `localhost`). Access is limited to people who can
  SSH to the host as that user. There is no other authentication, so do not share the account.
- No public HTTP listener and no unauthenticated exposure are supported.

## State and restarts

Managed state is a SQLite database (WAL, `synchronous=FULL`) at
`$WORKSTREAMS_DATA/managed/teams.sqlite`, created with mode `0600` in a `0700` directory.
If `WORKSTREAMS_DATA` is unset it defaults to `.local/demo` inside the Workstreams checkout, so
set it to a persistent private directory (not `/tmp`). It stores runs (with agents, decisions,
limits and pinned project context), the event log, the coordination workspace and routines.

On restart (`makeManagedRuntime` in `managed-runtime.mjs`):

- Every run is reloaded. A run that was live (`planning`, `working`, `waiting`, `verifying`)
  becomes **`paused`**; pending lead/review requests are cleared.
- In non-terminal runs, agents that were `running`, `queued` or `integrating` become
  **`interrupted`**, their lease is cleared, and their coordination claims are released.
  A `restart_interrupted` event ("Previous process stopped. Inspect evidence before resuming.")
  is recorded. Pending human decisions stay pending. Terminal runs (`stopped`, `done`, `review`)
  are unchanged.
- Nothing is resumed or retried automatically. You resume a paused run explicitly; any new turn
  (including resuming an existing session ID) passes the full subscription preflight and the Linux
  isolation probe again. In-flight Claude turns from before the restart are not replayed.
- Routines are reloaded from the same database; their start claims use durable
  compare-and-swap (`saveRoutine`), see `routines.mjs` for claim recovery and missed-tick
  coalescing. Scheduled starts go through the same `managed.create` preflights.
- On `SIGTERM`/`SIGINT` the server stops the routine timer, closes the HTTP server and the
  database cleanly.

## Verification and remaining deployment checks

- **Real Linux confinement:** validated on a Linux host with Node 24.24.0 in an approved versioned toolchain. The direct bwrap strategy failed closed because the host denied its loopback NETLINK_ROUTE setup; the outer-unshare strategy passed the full probe, an actual approved command (including checkout write, host-outside preservation, distinct network namespace and loopback-only), and rejection of an unapproved command. The probe treats a private tmpfs shadow write differently from a host-file mutation and refuses the latter. Unit tests also cover strategy order, exact arguments and injected failures. The host-specific test is skipped off Linux.
- **End-to-end cloud service:** no long-running hosted Workstreams service, SSH tunnel or live cloud subscription session has been
  exercised. Restart semantics are covered only by in-process unit tests (for example the
  restart cases in `test/routines.test.mjs`), not by restarting a server on a remote machine.
- Distro-specific userns/AppArmor policies, SELinux, and container-in-container setups.
- Node toolchains whose shared libraries live outside `<tree>` (they will fail the probe closed).
- The real Claude Agent SDK and subscription path on Linux (no `node_modules` or network in
  the development clone).

Before relying on this, run `node --test test/cloud-execution.test.mjs` on the host (the real
bwrap test must pass, not skip), run one approved command, and confirm
`preflightLinuxIsolation()` returns `{ok:true}` (its `strategy` field shows `direct` or
`unshare`).
