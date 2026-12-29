// Per-project command permission policy. Dependency-free core: node: builtins only.
//
// A policy lists bounded local command *families* (a program plus allowed argument
// patterns) and exact named *checks* ({command,args}, the same shape used by routines
// and approved implementor checks). evaluate() answers allow / deny / needs-approval:
//   - deny:           hard rules that no policy can override: shells and command
//                     indirection, network tools and network subcommands, credential
//                     paths and env, interpreter eval flags, shell metacharacters,
//                     absolute/parent paths, lead role, unapproved external actions
//                     (push/publish/deploy/merge...).
//   - allow:          the command matches a listed family or named check. These are
//                     auto-allowed with no repeated confirmation, bounded by timeout and
//                     output limits. "allow" is a policy answer only: execution must still
//                     go through the existing role, OS sandbox and billing guards.
//   - needs-approval: anything else. It is not run; a human may expand the policy.
//
// Expanding a policy (adding families/checks) requires a recorded proposal approved by
// a human with id and timestamp. Agents can propose but never approve. Every write is a
// compare-and-swap on the policy version. Narrowing (removals) needs no approval.
import { createHash, randomUUID } from 'node:crypto';

export const POLICY_SCHEMA = 1;
export const LIMITS = Object.freeze({
  maxFamilies: 40, maxChecks: 30, maxPatterns: 12, maxTokens: 40, maxArgs: 40, maxArgLength: 400,
  minTimeoutMs: 1_000, maxTimeoutMs: 600_000, defaultTimeoutMs: 120_000,
  minOutputBytes: 1_024, maxOutputBytes: 262_144, defaultOutputBytes: 24_000,
  maxHistory: 100,
});

const fail = (message, code = 'policy_invalid') => Object.assign(Error(message), { code });
const PROGRAM = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const NAME = /^[a-z0-9][a-z0-9._:-]{0,63}$/;
const PROJECT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
// Characters with meaning to a shell. Commands are never passed to a shell, but they are
// still refused so a policy can never be mistaken for, or turned into, a shell string.
const META = /[;&|`$<>(){}[\]*?!~#'"\\\x00-\x1f\x7f]/;

const set = (...xs) => new Set(xs);
export const DENIED_PROGRAMS = Object.freeze({
  shell: set('sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'mksh', 'csh', 'tcsh', 'ash', 'busybox', 'pwsh', 'powershell', 'cmd', 'cmd.exe', 'rc', 'nu', 'xonsh', 'elvish'),
  indirection: set('env', 'xargs', 'sudo', 'su', 'doas', 'nohup', 'nice', 'ionice', 'timeout', 'watch', 'eval', 'exec', 'script', 'expect', 'parallel', 'chroot', 'unshare', 'nsenter', 'setsid', 'stdbuf', 'strace', 'ltrace', 'gdb', 'lldb', 'osascript', 'open', 'xdg-open', 'launchctl', 'systemctl', 'service', 'crontab', 'at', 'batch', 'npx', 'pnpx', 'bunx', 'awk', 'gawk', 'mawk', 'nawk', 'sed', 'perl', 'vim', 'vi', 'nvim', 'emacs', 'less', 'more', 'man'),
  network: set('curl', 'wget', 'ssh', 'scp', 'sftp', 'rsync', 'nc', 'ncat', 'netcat', 'telnet', 'ftp', 'tftp', 'socat', 'dig', 'nslookup', 'host', 'ping', 'ping6', 'traceroute', 'mtr', 'nmap', 'gh', 'hub', 'glab', 'aws', 'gcloud', 'gsutil', 'az', 'kubectl', 'helm', 'docker', 'podman', 'heroku', 'vercel', 'netlify', 'fly', 'flyctl', 'firebase', 'terraform', 'pulumi', 'ansible', 'ansible-playbook', 'openssl', 'aria2c', 'httpie', 'http', 'https', 'lynx', 'w3m', 'links', 'mosh', 'sshpass', 'ngrok', 'cloudflared', 'tailscale', 'wrangler', 'twine', 'slack'),
  credentials: set('security', 'keychain', 'pass', 'gpg', 'gpg2', 'op', 'vault', 'printenv', 'set', 'export', 'declare', 'git-credential', 'secret-tool', 'kinit', 'aws-vault'),
  permissions: set('chmod', 'chown', 'chgrp', 'chflags', 'setfacl', 'chattr', 'xattr', 'passwd', 'useradd', 'usermod', 'visudo', 'mount', 'umount', 'dd', 'mkfs', 'diskutil', 'shutdown', 'reboot', 'kill', 'killall', 'pkill'),
});
const INTERPRETERS = set('node', 'nodejs', 'python', 'python2', 'python3', 'ruby', 'php', 'deno', 'bun', 'lua', 'luajit', 'rscript', 'tclsh', 'jshell', 'irb', 'ghci', 'julia', 'swift');
const EVAL_FLAGS = set('-e', '--eval', '-p', '--print', '-c', '-i', '--interactive', '--input-type', '-r', '--require', '--import', '--loader', '--experimental-loader', '-m', '--inspect', '--inspect-brk', '-E', '-x', 'repl', 'eval');
const PACKAGE_MANAGERS = set('npm', 'pnpm', 'yarn', 'bun', 'pip', 'pip3', 'uv', 'poetry', 'cargo', 'gem', 'bundle', 'go', 'composer', 'mvn', 'gradle', 'deno');
const PM_NETWORK = set('install', 'i', 'ci', 'add', 'update', 'upgrade', 'up', 'exec', 'dlx', 'x', 'create', 'init', 'login', 'logout', 'adduser', 'token', 'whoami', 'access', 'owner', 'unpublish', 'deprecate', 'dist-tag', 'search', 'view', 'info', 'outdated', 'audit', 'fetch', 'get', 'download', 'sync', 'lock', 'remove', 'uninstall', 'link', 'global', 'self', 'set', 'config');
const GIT_NETWORK = set('fetch', 'pull', 'clone', 'ls-remote', 'remote', 'submodule', 'send-email', 'request-pull', 'daemon', 'http-backend', 'credential', 'config', 'svn', 'p4', 'archive', 'bundle', 'filter-branch', 'gc', 'prune');
const GIT_DENIED_FLAGS = /^(?:-c|--config-env|--exec-path|--upload-pack|--receive-pack|--git-dir|--work-tree|-C|--namespace|--super-prefix)(?:=|$)/;
// Any of these as an argument means an outward-facing action. Never auto-allowed;
// enabling them is a separate, explicit human decision outside this policy.
export const EXTERNAL_ACTIONS = Object.freeze(set('push', 'publish', 'deploy', 'merge', 'release', 'upload', 'submit', 'approve', 'send', 'promote', 'rollout'));
const FIND_EXEC = set('-exec', '-execdir', '-ok', '-okdir', '-delete', '-fprint', '-fprintf', '-fls');
const SENSITIVE_SEGMENT = /^(?:\.(?:git|svn|hg|claude|ssh|aws|gnupg|gpg|config|npmrc|yarnrc|pypirc|netrc|env|docker|kube|azure|gcloud|git-credentials|bash_history|zsh_history|history|password-store|vault-token|terraformrc)(?:\..*)?|id_rsa.*|id_ed25519.*|id_ecdsa.*|id_dsa.*|authorized_keys|known_hosts|credentials(?:\.json)?|secrets?(?:\..*)?|shadow|keychain.*|.*\.(?:pem|key|p12|pfx|keystore|jks|kdbx|asc|gpg))$/i;
const CREDENTIAL_ENV = /(TOKEN|SECRET|PASSW|PASSPHRASE|KEY|CREDENTIAL|AUTH|COOKIE|SESSION|PRIVATE|CERT|^AWS_|^GH_|^GITHUB_|^GITLAB_|^NPM_|^ANTHROPIC|^OPENAI|^CLAUDE|^AZURE_|^GOOGLE_|^GCP_|^SLACK_)/i;
const DANGEROUS_ENV = /^(PATH|HOME|SHELL|ENV|BASH_ENV|ZDOTDIR|IFS|PS4|PROMPT_COMMAND|NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|LD_.*|DYLD_.*|GIT_.*|SSH_.*|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|PYTHON(PATH|STARTUP|HOME)|PERL5(LIB|OPT)|RUBYOPT|RUBYLIB|NPM_CONFIG_.*|EDITOR|VISUAL|PAGER|BROWSER|TMPDIR)$/i;

const clamp = (value, fallback, lo, hi) => {
  if (value == null) return fallback;
  if (Number.isSafeInteger(value) && value >= lo && value <= hi) return value;
  throw fail('Limit must be an integer from ' + lo + ' to ' + hi + '.');
};
const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const str = (v, label, max) => {
  if (typeof v !== 'string' || !v.trim() || v.length > max) throw fail('Invalid ' + label + '.');
  return v.trim();
};
const optionalText = (v, label, max) => (v == null || v === '' ? '' : str(v, label, max));
export function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
  return JSON.stringify(value);
}
export const digestOf = value => createHash('sha256').update(canonicalJson(value)).digest('hex');

// ---------- hard rules (never overridable) ----------
function deniedProgram(program) {
  const p = program.toLowerCase();
  for (const [category, names] of Object.entries(DENIED_PROGRAMS)) if (names.has(p)) return category;
  return null;
}
const sensitivePath = arg => {
  const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : arg;
  const parts = [...arg.split(/[/=,:]/), ...value.split('/')].filter(Boolean);
  if (value.startsWith('/') || arg.startsWith('/')) return 'Absolute paths are not allowed; use paths relative to the checkout.';
  if (parts.some(s => s === '..')) return 'Parent-directory paths are not allowed.';
  if (parts.some(s => SENSITIVE_SEGMENT.test(s))) return 'credentials';
  return null;
};
/** Hard rules no policy can override. Returns null or {decision:'deny', category, reason}. */
export function hardDeny(program, args, { env, role } = {}) {
  const deny = (category, reason) => ({ decision: 'deny', category, reason });
  if (role === 'lead') return deny('role', 'The lead has no command execution.');
  if (typeof program !== 'string' || !PROGRAM.test(program)) {
    if (typeof program === 'string' && (program.includes('/') || program.includes(' ') || META.test(program))) {
      return deny('shell', 'Programs are bare names; paths and shell strings are not accepted.');
    }
    return deny('invalid', 'Invalid program name.');
  }
  if (!Array.isArray(args) || args.length > LIMITS.maxArgs) return deny('invalid', 'Arguments must be a list of at most ' + LIMITS.maxArgs + '.');
  const category = deniedProgram(program);
  if (category) return deny(category, 'The program "' + program + '" is never allowed (' + category + ').');
  const p = program.toLowerCase();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const n = 'Argument ' + (i + 1);
    if (typeof a !== 'string' || a.length > LIMITS.maxArgLength) return deny('invalid', 'Each argument must be a string of at most ' + LIMITS.maxArgLength + ' characters.');
    if (META.test(a)) return deny('shell', n + ' contains shell metacharacters or control characters.');
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(a) || /^[^\s@/=]+@[^\s/]+:/.test(a) || /(?:^|=)(?:https?|ssh|git|ftp|wss?):/i.test(a)) return deny('network', n + ' is a network address.');
    const path = sensitivePath(a);
    if (path === 'credentials') return deny('credentials', n + ' refers to a credential or protected path.');
    if (path) return deny('path', path);
    if (/^--?(?:token|password|passwd|secret|api-?key|auth|otp|registry|proxy|host|server|remote|url|endpoint)(?:=|$)/i.test(a)) return deny('credentials', 'Credential or remote endpoint flags are not allowed.');
    const word = a.toLowerCase();
    if (EXTERNAL_ACTIONS.has(word) || (word.startsWith('--') && EXTERNAL_ACTIONS.has(word.slice(2).split('=')[0]))) {
      return deny('external', 'External action "' + a + '" is not approved. Remote push/publish/deploy/merge must be enabled explicitly by a human outside the command policy.');
    }
    if (FIND_EXEC.has(a)) return deny('indirection', 'Command execution and deletion flags ("' + a + '") are not allowed.');
    if (INTERPRETERS.has(p) && (EVAL_FLAGS.has(a.split('=')[0]) || (/^-[A-Za-z]{2,}$/.test(a) && /[ecpmiE]/.test(a.slice(1))))) {
      return deny('shell', 'Inline code evaluation ("' + a + '") is not allowed.');
    }
  }
  const first = args.find(a => !a.startsWith('-'))?.toLowerCase();
  if (PACKAGE_MANAGERS.has(p) && first && PM_NETWORK.has(first)) return deny('network', '"' + program + ' ' + first + '" may use the network or change installed packages.');
  if (p === 'git') {
    if (args.some(a => GIT_DENIED_FLAGS.test(a))) return deny('shell', 'Git configuration overrides are not allowed.');
    if (first && GIT_NETWORK.has(first)) return deny('network', '"git ' + first + '" may use the network or rewrite configuration.');
  }
  if (env != null) {
    if (!plain(env)) return deny('invalid', 'Environment must be a plain object.');
    for (const [k, v] of Object.entries(env)) {
      if (!ENV_NAME.test(k)) return deny('invalid', 'Invalid environment variable name.');
      if (CREDENTIAL_ENV.test(k)) return deny('credentials', 'Environment variable "' + k + '" looks like a credential.');
      if (DANGEROUS_ENV.test(k)) return deny('shell', 'Environment variable "' + k + '" can change program loading or remote access.');
      if (typeof v !== 'string' || v.length > LIMITS.maxArgLength || META.test(v)) return deny('invalid', 'Invalid environment variable value.');
    }
  }
  return null;
}

// ---------- validation ----------
function token(raw, last) {
  if (typeof raw === 'string') {
    if (raw.length > LIMITS.maxArgLength || META.test(raw)) throw fail('Literal arguments may not contain shell metacharacters.');
    return raw;
  }
  if (!plain(raw)) throw fail('Each argument pattern is a literal string or one of {oneOf}, {regex}, {path}, {rest}.');
  const keys = Object.keys(raw);
  if (keys.length === 1 && Array.isArray(raw.oneOf)) {
    if (!raw.oneOf.length || raw.oneOf.length > 40) throw fail('oneOf needs 1 to 40 values.');
    if (raw.oneOf.some(v => typeof v !== 'string')) throw fail('oneOf values are literal strings.');
    return { oneOf: raw.oneOf.map(v => token(v, false)) };
  }
  if (keys.length === 1 && typeof raw.regex === 'string') {
    if (!raw.regex || raw.regex.length > 200) throw fail('Pattern regex must be 1 to 200 characters.');
    try { new RegExp('^(?:' + raw.regex + ')$', 'u'); } catch { throw fail('Pattern regex is not valid.'); }
    return { regex: raw.regex };
  }
  if (keys.length === 1 && raw.path === 'relative') return { path: 'relative' };
  if ('rest' in raw && keys.every(k => k === 'rest' || k === 'max')) {
    if (!last) throw fail('A {rest} pattern must be last.');
    if (plain(raw.rest) && 'rest' in raw.rest) throw fail('Nested {rest} is not allowed.');
    return { rest: token(raw.rest, false), max: clamp(raw.max, 8, 1, LIMITS.maxArgs) };
  }
  throw fail('Unknown argument pattern.');
}
function validateFamily(raw) {
  if (!plain(raw)) throw fail('Invalid command family.');
  const id = str(raw.id, 'family id', 64);
  if (!NAME.test(id)) throw fail('Family id must be lowercase letters, digits, ".", "_", ":" or "-".');
  const program = str(raw.program, 'program', 64);
  if (!PROGRAM.test(program)) throw fail('Program must be a bare executable name, not a path or shell string.', 'policy_forbidden');
  const category = deniedProgram(program);
  if (category) throw fail('The program "' + program + '" can never be allowed (' + category + ').', 'policy_forbidden');
  if (!Array.isArray(raw.patterns) || !raw.patterns.length || raw.patterns.length > LIMITS.maxPatterns) throw fail('A family needs 1 to ' + LIMITS.maxPatterns + ' argument patterns.');
  const patterns = raw.patterns.map(p => {
    if (!Array.isArray(p) || p.length > LIMITS.maxTokens) throw fail('Each pattern is a list of argument tokens.');
    return p.map((t, i) => token(t, i === p.length - 1));
  });
  for (const p of patterns) {
    const literals = p.flatMap(t => (typeof t === 'string' ? [t] : t.oneOf ?? []));
    for (const lit of literals) {
      const denied = hardDeny(program, [lit]);
      if (denied) throw fail('Family "' + id + '" includes a forbidden argument: ' + denied.reason, 'policy_forbidden');
    }
    const denied = hardDeny(program, p.filter(t => typeof t === 'string'));
    if (denied) throw fail('Family "' + id + '" includes a forbidden argument: ' + denied.reason, 'policy_forbidden');
  }
  const env = raw.env == null ? [] : raw.env;
  if (!Array.isArray(env) || env.length > 16 || env.some(k => typeof k !== 'string' || !ENV_NAME.test(k) || CREDENTIAL_ENV.test(k) || DANGEROUS_ENV.test(k))) {
    throw fail('Family environment names must be ordinary, non-credential variables.', 'policy_forbidden');
  }
  return {
    id, program, patterns, env: [...new Set(env)].sort(),
    description: optionalText(raw.description, 'description', 300),
    timeoutMs: clamp(raw.timeoutMs, LIMITS.defaultTimeoutMs, LIMITS.minTimeoutMs, LIMITS.maxTimeoutMs),
    maxOutputBytes: clamp(raw.maxOutputBytes, LIMITS.defaultOutputBytes, LIMITS.minOutputBytes, LIMITS.maxOutputBytes),
  };
}
function validateCheck(raw) {
  if (!plain(raw)) throw fail('Invalid check.');
  const name = str(raw.name, 'check name', 64);
  if (!NAME.test(name)) throw fail('Check name must be lowercase letters, digits, ".", "_", ":" or "-".');
  const command = str(raw.command, 'check command', 64);
  if (!Array.isArray(raw.args)) throw fail('Checks require a program and an argument list.');
  const denied = hardDeny(command, raw.args);
  if (denied) throw fail('Check "' + name + '" is forbidden: ' + denied.reason, 'policy_forbidden');
  return {
    name, command, args: raw.args.slice(),
    description: optionalText(raw.description, 'description', 300),
    timeoutMs: clamp(raw.timeoutMs, LIMITS.defaultTimeoutMs, LIMITS.minTimeoutMs, LIMITS.maxTimeoutMs),
    maxOutputBytes: clamp(raw.maxOutputBytes, LIMITS.defaultOutputBytes, LIMITS.minOutputBytes, LIMITS.maxOutputBytes),
  };
}
/** Validates the rule part of a policy ({families, checks}). Throws on anything forbidden. */
export function validateRules(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw fail('Invalid policy.');
  const families = input.families ?? [];
  const checks = input.checks ?? [];
  if (!Array.isArray(families) || families.length > LIMITS.maxFamilies) throw fail('At most ' + LIMITS.maxFamilies + ' command families.');
  if (!Array.isArray(checks) || checks.length > LIMITS.maxChecks) throw fail('At most ' + LIMITS.maxChecks + ' checks.');
  const out = { families: families.map(validateFamily), checks: checks.map(validateCheck) };
  for (const [list, key] of [[out.families, 'id'], [out.checks, 'name']]) {
    if (new Set(list.map(x => x[key])).size !== list.length) throw fail('Duplicate ' + key + ' in policy.');
  }
  out.families.sort((a, b) => a.id.localeCompare(b.id));
  out.checks.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}
export const rulesDigest = rules => digestOf({ families: rules.families, checks: rules.checks });

/** An empty policy: nothing is auto-allowed, everything not hard-denied needs approval. */
export function emptyPolicy(projectId) {
  if (typeof projectId !== 'string' || !PROJECT.test(projectId)) throw fail('Invalid project id.');
  const rules = { families: [], checks: [] };
  return { schema: POLICY_SCHEMA, projectId, version: 0, ...rules, digest: rulesDigest(rules), updatedAt: null, history: [] };
}

// ---------- evaluation ----------
function matchToken(t, arg) {
  if (typeof t === 'string') return arg === t;
  if (t.oneOf) return t.oneOf.includes(arg);
  if (t.regex) return new RegExp('^(?:' + t.regex + ')$', 'u').test(arg);
  if (t.path) return arg.length > 0 && !arg.startsWith('-') && !sensitivePath(arg) && !arg.split('/').some(s => !s);
  return false;
}
function matchPattern(pattern, args) {
  let i = 0;
  for (const t of pattern) {
    if (typeof t !== 'string' && t.rest) {
      const remaining = args.length - i;
      return remaining <= t.max && args.slice(i).every(a => matchToken(t.rest, a));
    }
    if (i >= args.length || !matchToken(t, args[i])) return false;
    i++;
  }
  return i === args.length;
}

/**
 * evaluate(command, args, policy, {env, role}) -> {decision, category, reason, ...}
 * 'allow' carries {family|check, timeoutMs, maxOutputBytes, confirm:false, sandboxRequired:true}.
 * The policy is only an additional gate: callers still apply role, sandbox and billing guards.
 */
export function evaluate(command, args, policy, options = {}) {
  const denied = hardDeny(command, args, options);
  if (denied) return { ...denied, confirm: false };
  const p = policy && typeof policy === 'object' ? policy : { families: [], checks: [] };
  const envKeys = Object.keys(options.env ?? {});
  const bounded = (rule, extra) => ({
    decision: 'allow', category: 'policy', confirm: false, sandboxRequired: true,
    timeoutMs: rule.timeoutMs, maxOutputBytes: rule.maxOutputBytes, policyVersion: p.version ?? 0, ...extra,
  });
  if (!envKeys.length) {
    for (const c of p.checks ?? []) {
      if (c.command === command && c.args.length === args.length && c.args.every((a, i) => a === args[i])) {
        return bounded(c, { check: c.name, reason: 'Named check "' + c.name + '" is allowed by the project policy.' });
      }
    }
  }
  for (const f of p.families ?? []) {
    if (f.program !== command) continue;
    if (envKeys.some(k => !f.env.includes(k))) continue;
    if (f.patterns.some(pattern => matchPattern(pattern, args))) {
      return bounded(f, { family: f.id, reason: 'Command family "' + f.id + '" is allowed by the project policy.' });
    }
  }
  return {
    decision: 'needs-approval', category: 'unlisted', confirm: true,
    reason: 'This command is not in the project policy. It was not run; a human can approve a policy change to allow it.',
    suggestion: { addChecks: [{ name: 'proposed-' + digestOf([command, args]).slice(0, 8), command, args: args.slice() }] },
  };
}

/** Resolve a named check to an exact command, re-evaluated against the policy. */
export function resolveCheck(name, policy) {
  const check = (policy?.checks ?? []).find(c => c.name === name);
  if (!check) throw fail('Unknown check "' + String(name).slice(0, 64) + '".', 'check_unknown');
  const verdict = evaluate(check.command, check.args, policy);
  if (verdict.decision !== 'allow') throw fail(verdict.reason, 'check_denied');
  return { name: check.name, command: check.command, args: check.args.slice(), timeoutMs: check.timeoutMs, maxOutputBytes: check.maxOutputBytes };
}
/** Exact {command,args} pairs for routines / approved implementor checks. */
export const approvedCommands = policy => (policy?.checks ?? []).map(c => ({ command: c.command, args: c.args.slice() }));

// ---------- approvals and storage ----------
const ACTOR_KINDS = ['human', 'agent', 'lead', 'implementor', 'routine', 'steward', 'system'];
const actorOf = (raw, label) => {
  if (!plain(raw)) throw fail('Missing ' + label + '.', 'actor_invalid');
  if (!ACTOR_KINDS.includes(raw.kind)) throw fail('Invalid ' + label + ' kind.', 'actor_invalid');
  return { kind: raw.kind, id: str(raw.id, label + ' id', 200) };
};
/** Default human check: kind must be 'human'. Servers should inject a verifier tied to an authenticated UI session. */
const defaultIsHuman = actor => actor?.kind === 'human';

/** In-memory store with the same compare-and-swap contract as the SQLite stores. */
export function memoryPolicyStore() {
  const policies = new Map(), proposals = new Map();
  const cas = (map, key, value, expected) => {
    const prior = map.has(key) ? JSON.parse(map.get(key)).version : 0;
    if (prior !== expected || value.version !== expected + 1) return false;
    map.set(key, JSON.stringify(value));
    return true;
  };
  return {
    loadPolicy: projectId => (policies.has(projectId) ? JSON.parse(policies.get(projectId)) : null),
    savePolicy: (policy, expectedVersion) => cas(policies, policy.projectId, policy, expectedVersion),
    loadProposals: projectId => [...proposals.values()].map(v => JSON.parse(v)).filter(p => !projectId || p.projectId === projectId),
    loadProposal: id => (proposals.has(id) ? JSON.parse(proposals.get(id)) : null),
    saveProposal: (proposal, expectedVersion) => cas(proposals, proposal.id, proposal, expectedVersion),
  };
}

function applyChange(rules, change) {
  const removeF = new Set(change.removeFamilies ?? []), removeC = new Set(change.removeChecks ?? []);
  const addF = change.addFamilies ?? [], addC = change.addChecks ?? [];
  const ids = new Set(addF.map(f => f?.id)), names = new Set(addC.map(c => c?.name));
  return validateRules({
    families: [...rules.families.filter(f => !removeF.has(f.id) && !ids.has(f.id)), ...addF],
    checks: [...rules.checks.filter(c => !removeC.has(c.name) && !names.has(c.name)), ...addC],
  });
}
function validateChange(raw) {
  if (!plain(raw)) throw fail('Invalid policy change.');
  const keys = ['addFamilies', 'addChecks', 'removeFamilies', 'removeChecks'];
  if (Object.keys(raw).some(k => !keys.includes(k))) throw fail('Unknown policy change field.');
  const out = {};
  for (const k of keys) {
    if (raw[k] == null) continue;
    if (!Array.isArray(raw[k]) || raw[k].length > 40) throw fail('Invalid ' + k + '.');
    out[k] = k.startsWith('remove') ? raw[k].map(x => str(x, k, 64)) : structuredClone(raw[k]);
  }
  if (!Object.keys(out).length) throw fail('The policy change is empty.');
  return out;
}

/**
 * Policy manager.
 * @param store    memoryPolicyStore()-compatible {loadPolicy, savePolicy, loadProposals, loadProposal, saveProposal}
 * @param clock    () => ms
 * @param isHuman  (actor) => bool. Must only be true for an authenticated human decision; agent tools must never reach approve().
 */
export function makePolicyManager({ store = memoryPolicyStore(), clock = Date.now, isHuman = defaultIsHuman, newId = randomUUID } = {}) {
  const iso = () => new Date(clock()).toISOString();
  const get = projectId => store.loadPolicy(projectId) ?? emptyPolicy(projectId);
  function save(prev, rules, entry) {
    const version = prev.version + 1, digest = rulesDigest(rules), at = iso();
    const next = {
      schema: POLICY_SCHEMA, projectId: prev.projectId, version,
      families: rules.families, checks: rules.checks, digest, updatedAt: at,
      history: [...(prev.history ?? []), { ...entry, version, digest, at }].slice(-LIMITS.maxHistory),
    };
    if (!store.savePolicy(next, prev.version)) throw fail('The policy changed elsewhere; reload before retrying.', 'policy_conflict');
    return next;
  }
  const requireHuman = raw => {
    const actor = actorOf(raw, 'approver');
    if (actor.kind !== 'human' || isHuman(raw) !== true) throw fail('Only a human can approve policy changes. Agents may propose but never approve.', 'approval_required');
    return actor;
  };

  function propose(projectId, change, { by, reason = '' } = {}) {
    const policy = get(projectId);
    const proposer = actorOf(by, 'proposer');
    const normalized = validateChange(change);
    const result = applyChange(policy, normalized); // throws if anything is forbidden
    const proposal = {
      id: newId(), projectId: policy.projectId, version: 1, status: 'pending',
      baseVersion: policy.version, baseDigest: policy.digest, change: normalized, changeDigest: digestOf(normalized),
      resultDigest: rulesDigest(result), proposedBy: proposer, reason: String(reason).slice(0, 1000), createdAt: iso(),
      decision: null,
    };
    if (!store.saveProposal(proposal, 0)) throw fail('Proposal id collision.', 'policy_conflict');
    return structuredClone(proposal);
  }
  function decide(proposal, patch) {
    const next = { ...proposal, ...patch, version: proposal.version + 1 };
    if (!store.saveProposal(next, proposal.version)) throw fail('The proposal changed elsewhere; reload before retrying.', 'policy_conflict');
    return next;
  }
  function pending(proposalId) {
    const proposal = typeof proposalId === 'string' ? store.loadProposal(proposalId) : null;
    if (!proposal) throw fail('Proposal not found.', 'proposal_unknown');
    if (proposal.status !== 'pending') throw fail('Proposal is already ' + proposal.status + '.', 'proposal_closed');
    if (digestOf(proposal.change) !== proposal.changeDigest) throw fail('Proposal content does not match its digest.', 'proposal_tampered');
    return proposal;
  }
  /** Human approval: records {id, approver, approvedAt} and applies the change with version CAS. */
  function approve(proposalId, { approver, note = '', expectedVersion } = {}) {
    const human = requireHuman(approver);
    const proposal = pending(proposalId);
    if (proposal.proposedBy.kind !== 'human' && proposal.proposedBy.id === human.id) throw fail('A proposer cannot approve its own proposal.', 'approval_required');
    const policy = get(proposal.projectId);
    if (policy.version !== proposal.baseVersion || policy.digest !== proposal.baseDigest || (expectedVersion != null && expectedVersion !== policy.version)) {
      decide(proposal, { status: 'stale', decision: { at: iso(), by: human, note: 'Policy changed since proposal.' } });
      throw fail('The policy changed since this proposal; propose again.', 'policy_conflict');
    }
    const rules = applyChange(policy, proposal.change);
    if (rulesDigest(rules) !== proposal.resultDigest) throw fail('Proposal result does not match.', 'proposal_tampered');
    const approval = {
      id: newId(), proposalId: proposal.id, projectId: proposal.projectId, approver: human, approvedAt: iso(),
      note: String(note).slice(0, 1000), baseVersion: policy.version, resultVersion: policy.version + 1,
      changeDigest: proposal.changeDigest, proposedBy: proposal.proposedBy,
    };
    // Close the proposal first so a concurrent second approval cannot apply it twice.
    decide(proposal, { status: 'approved', decision: approval });
    const next = save(policy, rules, { action: 'expand', approvalId: approval.id, proposalId: proposal.id, by: human });
    return { policy: structuredClone(next), approval: structuredClone(approval) };
  }
  function reject(proposalId, { by, note = '' } = {}) {
    const actor = actorOf(by, 'rejecter');
    const proposal = pending(proposalId);
    if (actor.kind !== 'human' && actor.id !== proposal.proposedBy.id) throw fail('Only a human or the proposer can withdraw a proposal.', 'approval_required');
    return structuredClone(decide(proposal, { status: actor.kind === 'human' ? 'rejected' : 'withdrawn', decision: { at: iso(), by: actor, note: String(note).slice(0, 1000) } }));
  }
  /** Narrowing never needs approval; any actor may remove families or checks. */
  function restrict(projectId, change, { by, expectedVersion } = {}) {
    const actor = actorOf(by, 'actor');
    const normalized = validateChange(change);
    if (normalized.addFamilies || normalized.addChecks) throw fail('Adding permissions requires a human-approved proposal.', 'approval_required');
    const policy = get(projectId);
    if (expectedVersion != null && expectedVersion !== policy.version) throw fail('The policy changed elsewhere; reload before retrying.', 'policy_conflict');
    return structuredClone(save(policy, applyChange(policy, normalized), { action: 'restrict', by: actor, change: normalized }));
  }
  return {
    get: projectId => structuredClone(get(projectId)),
    evaluate: (projectId, command, args, options) => evaluate(command, args, get(projectId), options),
    resolveCheck: (projectId, name) => resolveCheck(name, get(projectId)),
    approvedCommands: projectId => approvedCommands(get(projectId)),
    propose, approve, reject, restrict,
    proposals: (projectId, status) => store.loadProposals(projectId).filter(p => !status || p.status === status),
  };
}
