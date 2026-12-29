# SRT sandbox backend (`@anthropic-ai/sandbox-runtime` 0.0.84)

Status: **opt-in, experimental**. The existing native backend (macOS Seatbelt, Linux bubblewrap with
the direct → unshare fallback) stays the default and is unchanged. Nothing selects SRT implicitly.

## Selection

| Where | How |
| --- | --- |
| `managed-sandbox.mjs` (`sandboxCommand`, `verifyManagedShell`, `runManagedShell`) | option `backend:'srt'`, otherwise `WORKSTREAMS_SANDBOX_BACKEND=srt` |
| `managed-git.mjs` independent checks | `makeManagedGit({backend:'srt'})`, otherwise the same env var |

Unset or empty means `native`. Any other value is refused (`workspace_sandbox_unavailable`). If SRT is
selected and cannot be verified, the call fails closed: it never falls back to native or runs anything
unsandboxed. With the env var set, `managed-claude.mjs` already routes workspace file operations, the
shell preflight (`verifyManagedShell` returns a Promise for SRT, which `preflight` awaits) and
`repo_run` through SRT without code changes. The Linux bubblewrap isolation gate in `managed-claude`
(`requireLinuxIsolation`) still runs too, which is stricter, not looser.

## Pinned contract

- Package `@anthropic-ai/sandbox-runtime@0.0.84`, Node >= 22.12,
  integrity `sha512-uwaZWMpoaZ8mqIsbCRwtsTMFi1eXcuKSZryjijvej63jb8y934KE3B9VMIAUZkpQOV2YECVjeJWNJccd5yz0Og==`.
- `resolveSrt()` finds it at `<repo>/node_modules/@anthropic-ai/sandbox-runtime` (no `require.resolve`,
  no `import()`). It refuses symlinked packages, a symlinked or missing `dist/cli.js`, the wrong name or
  version, and Node < 22.12. Integrity is proven by either:
  - `tarball`: the SHA-512 of the published `.tgz` equals the pinned SRI, or
  - the npm lock record (`node_modules/.package-lock.json`, then `package-lock.json`) for
    `node_modules/@anthropic-ai/sandbox-runtime` carrying exactly that version and integrity. A lock record
    with a different value is refused.
  The lock record is only as trustworthy as the install that wrote it. It does not rehash installed
  files.
- Invocation (no shell on the host, one SRT process per command):
  `<realpath(process.execPath)> <pkg>/dist/cli.js --settings <scratch>/.workstreams-srt/settings.json -c <host-escaped exact argv>`.
  SRT's documented `-c` command-string mode avoids the positional CLI's double-quoting and word-round-trip edge cases. The host constructs the string exclusively by POSIX-single-quoting the resolved executable and every separately approved argument, never accepting model-provided shell text. Actual tests preserve empty arguments, leading tildes, quotes, exclamation marks and shell metacharacters. The child `PATH` is exactly `<nodeDir>:/usr/bin:/bin:/usr/sbin:/sbin`; the ambient Homebrew bash path is not granted.
- The env is clean: `PATH`, `HOME`/`TMPDIR`/`TMP`/`TEMP` = per-invocation scratch, `LANG`, and Git
  config/prompt/protocol locks. Nothing from the ambient environment is passed through.

## Trusted per-invocation settings (`buildSrtSettings`)

```
filesystem.denyRead  = ["/", <checkout secrets>, <home credential dirs>]
filesystem.allowRead = system trees, exact versioned Node toolchain, checkout, scratch, /dev/null, /dev/urandom
filesystem.allowWrite= [checkout, scratch]
filesystem.denyWrite = <checkout secrets>
network = {allowedDomains:[], deniedDomains:[], strictAllowlist:true, allowLocalBinding:false,
           allowUnixSockets:[], allowAllUnixSockets:false}
```

- System trees: macOS `/System,/usr,/bin,/sbin`. Linux uses the native bwrap list, filtered to paths
  that exist. Homebrew Node also adds `/opt/homebrew/Cellar` and `/opt/homebrew/etc/openssl@3`, matching
  the Seatbelt profile.
- The toolchain comes from `approvedNodeTree`, the same rule as native: a versioned tree, never home,
  `/`, or an unversioned directory.
- Checkout secrets: `.git .env .svn .hg .claude .npmrc .netrc .ssh .aws .gnupg .config` at the root
  (macOS denies them even when absent), plus every nested match from the native `secretMasks` scan
  (`.env*`, `*.pem`, `*.key`, …). The scan does not follow symlinks and fails closed above 20,000 entries.
- The checkout and scratch must be real (non-symlinked), normalized and disjoint. Neither may be `/`
  or contain the home directory.
- **No glob metacharacters**: on Linux, SRT expands deny globs when it wraps the command and does not
  support write globs. Any path containing `* ? [ ] { }` therefore fails the whole invocation.
- **Linux nonexistent paths**: only existing deny paths are emitted. A secret that the sandboxed process
  creates itself is not masked, because it was never a host secret.
- The settings file is created with `wx`, mode 0600, inside a fresh `mkdtemp` scratch dir. The scratch
  dir is removed in `finally`. There is no `SandboxManager` singleton and no shared state between
  concurrent agents.

## Fail-closed preflight (`preflightSrt`, via `verifyManagedShell({backend:'srt'})`)

This runs the real command path with host fixtures. It requires all of the following: exact argument
round-trip; checkout read/write works; outside file, sibling checkout and `.env` can be neither read nor
written; a child process runs but cannot read outside; host loopback TCP and a host Unix socket are
unreachable; on macOS, binding a local listener fails. Host fixture files must be unchanged afterwards.
Any problem means `workspace_sandbox_unavailable`. The result is never cached by the probe; the independent Git verifier proves confinement itself before executing a check.

## Tests

`node --test test/srt-sandbox.test.mjs`

- Always (no network, no `node_modules`): package verification, settings content, env/PATH, quoting,
  exact `node cli.js` spawn with `shell:false`, approval before location, routing and explicit
  selection, fail closed when absent or failing, a non-confining "SRT" rejected by the probe, cleanup,
  concurrency, timeout. These use a **fixture** CLI that only emulates the argv contract and does
  **not** sandbox anything.
- Real SRT (skipped unless the pinned package verifies): set
  `WORKSTREAMS_SRT_PACKAGE_ROOT=<private stage>/node_modules/@anthropic-ai/sandbox-runtime`
  (optionally `WORKSTREAMS_SRT_TARBALL=<published .tgz>`). Covers the preflight, the full
  read/write/sibling/secret/symlink/hardlink/child/loopback/IPv6/Unix-socket matrix, argument
  preservation, concurrent isolation, managed Git verification, and Linux-only nested masks plus a
  separate network namespace.

`node --test test/managed-git.test.mjs`

- Git-free fail-closed cases always run: explicit backend selection (unknown values refused), the
  check allowlist refusing shell commands, control characters and oversized lists before any Git
  or check work, and an unverifiable SRT package giving a failed check with no unsandboxed run.
- Git-fixture cases need a git that works in the current environment. Fixed candidates
  (`/usr/bin/git`, `/opt/homebrew/bin/git`, `/usr/local/bin/git`,
  `/Library/Developer/CommandLineTools/usr/bin/git`) are probed with a real init and commit. If none
  works, those cases skip and give the per-candidate reason. Inside the native macOS Seatbelt (the agent
  shell and the managed verifier), no candidate can work, by design:
  - `/usr/bin/git` is an xcrun shim. It dlopens `libxcrun.dylib` from the active developer directory
    (`/Applications/Xcode.app/...`), which is not in the read grant.
  - Homebrew git needs `/opt/homebrew/opt/pcre2`, which is not in the read grant.
  - Command Line Tools git runs, but the profile denies reading and writing any `.git` path component.
    This is the intended Git-metadata protection.
  Making these cases run there would mean granting Xcode, Homebrew or `.git` access, which is a
  weakening, so it is not done. They run wherever Git works normally (developer host, private
  independent stage).

## Known limits / parity

- **Pre-existing hardlinks** inside the checkout expose their inode in every path-based sandbox
  (Seatbelt, bwrap, SRT). Mitigations elsewhere: managed Git clones with `--no-hardlinks`, and the
  managed file tools refuse `nlink !== 1`. A real-SRT test records the behaviour as a diagnostic. It
  does not assert a guarantee.
- **Proxy**: SRT may start its own filtering proxy. With `allowedDomains: []` and `strictAllowlist`,
  every destination is denied. Direct loopback was verified denied on macOS by the host probe.
- **Linux**: denying `/` and then allowing specific paths is part of the contract but was **not yet
  observed** on a real Linux host. SRT on Linux also needs bubblewrap (and possibly socat/ripgrep) on
  `/usr/bin`. Until the gated Linux tests pass on the independent host, keep `native` on Linux.
- `strictAllowlist` sits under `network`, matching the host-probe config. If 0.0.84 rejects or ignores
  that key, the preflight still enforces no-network behaviourally.

## Dependency and host verification

`package.json` and `package-lock.json` pin `@anthropic-ai/sandbox-runtime@0.0.84` and its transitive package integrity records. The installed package's lock entry matches the published SRI above. Core modules import Node builtins only; a selected missing or unverified SRT dependency fails closed.

The real Mac test suite runs the official package, not just a fake CLI: preflight, approved exact argv, read/write and sibling/secret confinement, child processes, local TCP and Unix sockets, concurrent isolation, and independent Git verification. A synthetic pre-existing hardlink is a diagnostic of the shared path-sandbox limitation, not a guarantee. Batches of argument tests respect the existing 40-argument and 500-character approval limits.

Linux retains the native backend. On the independent Linux executor, SRT 0.0.84 and its dependencies were prepared in a private directory, but the real SRT host proxy could not bind a Unix socket (`EPERM`). A separate local Node socket fixture showed the same restriction outside SRT. There is no SRT Linux parity claim; do not select SRT on Linux before the actual preflight and confinement matrix pass on an ordinary supported Linux host. The tested native Linux backend remains unchanged.

Run `node --test test/srt-sandbox.test.mjs` on a supported independent host with the installed pinned package. The verifier's own sandbox cannot necessarily run nested OS sandbox or Git fixtures, and native agent checkouts intentionally lack dependencies; full independent host tests remain required before release.

Actual selected-backend provider checks on Mac (deterministic SDK fixture, real workspace operations):

```sh
WORKSTREAMS_SANDBOX_BACKEND=srt WORKSTREAMS_VERIFY_LOCAL_SANDBOX=1 node --test --test-name-pattern='worker can create files|real sandboxed workspace reads|real OS sandbox allows' test/managed-claude.test.mjs test/checker-provider.test.mjs
```

### Prepared verification environments (macOS, Nix)

Independent verification always uses a fresh detached checkout. A project with an
already-approved local test environment may have an operator provision a private
`verification-profile.json` beside that run (not inside the repository or any
agent checkout). Version 1 fields are `version: 1`, `root` (the selected original
repository), `source` (a separate clean checkout with frozen-lockfile installed
dependencies), `sourceHead` (its pinned commit), `nixRoots` (explicit immutable
Nix outputs for Node, pnpm and Ruby or other required programs), and optionally
`resolveLocalhost: true` for offline Node tools which need standard localhost
name resolution during initialization. The file must be owner-only (mode 0600).

The verifier compares all tracked dependency manifests/lockfiles with the target
revision before cloning only package-adjacent `node_modules` directories into
the detached checkout. Changed inputs fail closed and require a new prepared
dependency snapshot. No agent can supply or edit the profile. SRT receives only
the validated root-owned read-only Nix store closure, private scratch and checkout;
network and credential restrictions remain unchanged. The optional localhost
resolver supplies standard loopback address results inside Node, but grants no
DNS, bind or connection rights. Databases requiring local IPC remain separate explicitly authorized owner-host checks;
no arbitrary localhost access is added to the SRT verifier. The owner records
structured successful receipts for the exact revision, command, argv and cwd;
these are labeled owner-host evidence, not SRT execution. See
[owner verification repair](agent-cli.md#owner-verification-repair-human-only). Setup failures return environment-blocked with zero
executed checks, never a synthesized pass.
