#!/usr/bin/env node
// Workstreams agent CLI: start and supervise a managed team run on the local loopback server.
// node: builtins only. stdout is JSON only; stderr carries one actionable line per error.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile as nodeExecFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {normalizeCheck} from './verification-checks.mjs';

export const DEFAULT_PORT = 4320;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const HEX64 = /^[0-9a-f]{64}$/;
const ACCOUNT_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const NAMED_PROFILE = /^p_[0-9a-f]{16}$/;
const PERSONAL_PLANS = new Set(['pro', 'max', 'ultra']);
const MODELS = new Set(['sonnet', 'opus', 'haiku', 'fable']);
const WORKING = new Set(['draft', 'planning', 'working', 'waiting', 'verifying']);
const LEAD_ROLES = new Set(['lead']);
const USER_ROLES = new Set(['user', 'human']);
const CONFIGURE_HINT = 'a human must run `workstreams configure --from-run <id>` (human-only step) with a run they started after confirming included Team billing';
const RECONCILE = 'the run may or may not exist. Run `workstreams list` to reconcile before any retry; this command never retries';

export const USAGE = `Usage: workstreams <command> [options]

Commands:
  help                                  Show this help.
  configure --from-run <uuid> [--replace] [--account <name>]
                                        Human-only: record the owner-confirmed subscription from a prior run.
  start (--goal <text>|--goal-file <path>|--goal-stdin) --check '<JSON string array>' [--check ...]
        [--repo <path>] [--title <text>] [--guidance <text>]
        [--lead-model sonnet|opus|haiku|fable] [--implementor-model sonnet|opus|haiku|fable]
                                        Start one managed run (exactly one request; never retried).
  list                                  List managed runs.
  status <uuid>                         Summarize a run.
  message <uuid> --text <text>          Send direction to the run lead.
  wait <uuid> [--timeout <seconds>]     Poll until done (0), attention (2) or timeout (3). Default 60s.
  verification <uuid>                  Read the exact revision and approved checks.
  replace-checks <uuid> --file <JSON> --confirm-owner
  record-host-verification <uuid> --file <JSON> --confirm-owner
                                        Human-only: replace the contract or record an actual host receipt.

Every command except help also accepts --account <name> to use the owner config for a named
Claude account (~/.config/workstreams/accounts/<name>.json) instead of the default config.

Environment: WORKSTREAMS_PORT (default ${DEFAULT_PORT}), WORKSTREAMS_CLI_CONFIG (config path).
Exit codes: 0 ok/verified done, 1 usage/config/validation/transport error, 2 attention, 3 timeout.
`;

class CliError extends Error {
  constructor(message, code = 1) { super(message); this.code = code; }
}

export function parsePort(value) {
  if (value === undefined || value === '') return DEFAULT_PORT;
  if (typeof value !== 'string' || !/^[0-9]{1,5}$/.test(value)) throw new CliError('WORKSTREAMS_PORT must be an integer from 1 to 65535.');
  const port = Number(value);
  if (port < 1 || port > 65535) throw new CliError('WORKSTREAMS_PORT must be an integer from 1 to 65535.');
  return port;
}

export function makeHttpTransport({ port = DEFAULT_PORT, request = http.request, timeoutMs = 10_000 } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new CliError('WORKSTREAMS_PORT must be an integer from 1 to 65535.');
  return ({ method, path: reqPath, body }) => new Promise((resolve, reject) => {
    if (method !== 'GET' && method !== 'POST') return reject(new Error('Unsupported method.'));
    if (typeof reqPath !== 'string' || !reqPath.startsWith('/api/')) return reject(new Error('Invalid request path.'));
    const headers = { Host: `127.0.0.1:${port}`, Accept: 'application/json' };
    let payload;
    if (method === 'POST') {
      payload = JSON.stringify(body ?? {});
      headers.Origin = `http://127.0.0.1:${port}`;
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    let settled = false;
    const done = (fn, v) => { if (!settled) { settled = true; fn(v); } };
    const req = request({ host: '127.0.0.1', port, method, path: reqPath, headers, timeout: timeoutMs }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('error', err => done(reject, err));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        if (text) {
          try { parsed = JSON.parse(text); } catch { return done(reject, new Error(`Non-JSON response (HTTP ${res.statusCode}).`)); }
        }
        // Redirects are never followed; callers treat non-2xx as errors.
        done(resolve, { status: res.statusCode, body: parsed });
      });
    });
    req.on('timeout', () => { req.destroy(new Error('Request timed out.')); });
    req.on('error', err => done(reject, err));
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function pendingDecisions(run) {
  return (Array.isArray(run?.decisions) ? run.decisions : []).filter(d => d && d.status === 'pending');
}
function pendingHostRequests(run) {
  return (Array.isArray(run?.hostRequests) ? run.hostRequests : []).filter(h => h && h.status === 'pending');
}

// Runtime shapes: run.completion = {head, checks, summary, at}; run.evidence = {ok, head, stale?, reason, ...}.
// Returns null when the completion is backed by fresh, passing evidence for the same head; else a reason.
function completionProblem(run) {
  const c = run?.completion;
  if (!c || typeof c !== 'object' || Array.isArray(c) || typeof c.head !== 'string' || !c.head) return 'status done without verified completion';
  const ev = run.evidence;
  if (!ev || typeof ev !== 'object' || Array.isArray(ev) || ev.ok !== true) return 'status done without verified completion (no passing verification evidence)';
  if (ev.stale === true) return 'verification evidence is stale';
  if (ev.head !== c.head) return 'completion head does not match verified evidence';
  return null;
}

export function classifyRun(run) {
  const status = run?.status;
  const clear = pendingDecisions(run).length === 0 && pendingHostRequests(run).length === 0;
  if (status === 'done') return clear && completionProblem(run) === null ? 'done' : 'attention';
  if (WORKING.has(status) && clear) return 'working';
  return 'attention';
}

function attentionReason(run) {
  const decision = pendingDecisions(run)[0];
  if (decision) return `pending decision (${decision.kind ?? 'decision'}): ${clip(decision.text ?? '', 300)}`;
  const host = pendingHostRequests(run)[0];
  if (host) return `pending host request (${host.kind ?? 'request'})`;
  if (run?.status === 'done') return completionProblem(run) ?? 'status done without verified completion';
  const why = typeof run?.reason === 'string' && run.reason ? `: ${clip(run.reason, 300)}` : '';
  return `status ${run?.status ?? 'unknown'}${why}`;
}

function clip(text, n) {
  const s = String(text ?? '');
  return s.length > n ? s.slice(0, n) : s;
}

// Public account profile of a run: {id,label} from run.profileId/profileLabel only (never emails or hashes).
export function profileOf(run) {
  const id = run?.profileId;
  if (typeof id !== 'string' || !(id === 'default' || NAMED_PROFILE.test(id))) return null;
  const label = typeof run.profileLabel === 'string' && run.profileLabel ? clip(run.profileLabel, 40) : (id === 'default' ? 'Default' : null);
  return { id, label };
}

function parseArgs(tokens, spec) {
  // spec: { flags: {name: 'value'|'bool'|'multi'}, positionals: n }
  const opts = {}; const pos = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      const name = eq === -1 ? t.slice(2) : t.slice(2, eq);
      const kind = Object.hasOwn(spec.flags, name) ? spec.flags[name] : null;
      if (!kind) throw new CliError(`Unknown option --${clip(name, 40)}. Run \`workstreams --help\`.`);
      if (kind === 'bool') {
        if (eq !== -1) throw new CliError(`Option --${name} takes no value.`);
        opts[name] = true; continue;
      }
      let value;
      if (eq !== -1) value = t.slice(eq + 1);
      else {
        if (i + 1 >= tokens.length) throw new CliError(`Option --${name} needs a value.`);
        value = tokens[++i];
      }
      if (kind === 'multi') (opts[name] ??= []).push(value);
      else {
        if (name in opts) throw new CliError(`Option --${name} given more than once.`);
        opts[name] = value;
      }
    } else pos.push(t);
  }
  if (pos.length !== (spec.positionals ?? 0)) {
    throw new CliError(spec.positionals ? `Expected ${spec.positionals} argument(s): run id. Run \`workstreams --help\`.` : `Unexpected argument "${clip(pos[0], 80)}". Run \`workstreams --help\`.`);
  }
  if (opts.account !== undefined && !ACCOUNT_NAME.test(opts.account)) {
    throw new CliError('--account must be 1-32 characters: lowercase letters, digits, "_" or "-", starting with a letter or digit.');
  }
  return { opts, pos };
}

function requireUuid(value, label = 'run id') {
  if (typeof value !== 'string' || !UUID.test(value)) throw new CliError(`Invalid ${label}: expected a UUID.`);
  return value.toLowerCase();
}

export function parseCheck(text) {
  let value;
  try { value=JSON.parse(text); } catch { throw new CliError('--check must be a JSON array of strings or a check object with command and args.'); }
  if(Array.isArray(value)){
    if(!value.length||!value.every(s=>typeof s==='string'&&s.length))throw new CliError('--check must be a non-empty JSON array of non-empty strings.');
    value={command:value[0],args:value.slice(1)};
  }
  try{return normalizeCheck(value);}catch(err){throw new CliError(err.message);}
}

// --account <name> selects ~/.config/workstreams/accounts/<name>.json; otherwise the default config path.
function configPath(deps, account) {
  if (account !== undefined) {
    if (!ACCOUNT_NAME.test(account)) throw new CliError('Invalid --account name.');
    return path.join(deps.homedir(), '.config', 'workstreams', 'accounts', `${account}.json`);
  }
  const explicit = deps.env.WORKSTREAMS_CLI_CONFIG;
  if (typeof explicit === 'string' && explicit) return path.resolve(deps.cwd, explicit);
  return path.join(deps.homedir(), '.config', 'workstreams', 'cli.json');
}

export function loadConfig(file) {
  const fail = why => { throw new CliError(`No valid Workstreams owner config at ${file} (${why}); ${CONFIGURE_HINT}.`); };
  let st;
  try { st = fs.lstatSync(file); } catch { fail('missing'); }
  if (st.isSymbolicLink() || !st.isFile()) fail('not a regular file');
  if ((st.mode & 0o077) !== 0) fail('permissions allow group/other access; must be 0600');
  let cfg;
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    cfg = JSON.parse(fs.readFileSync(fd, 'utf8'));
  } catch { fail('unreadable or malformed'); } finally { if (fd !== undefined) fs.closeSync(fd); }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) fail('malformed');
  if (cfg.version !== 1 && cfg.version !== 2) fail('unsupported version');
  if (typeof cfg.reuseSubscriptionFromRunId !== 'string' || !UUID.test(cfg.reuseSubscriptionFromRunId)) fail('bad reuseSubscriptionFromRunId');
  if (typeof cfg.fableIncludedConfirmed !== 'boolean') fail('bad fableIncludedConfirmed');
  if (cfg.version === 1) {
    if (cfg.plan !== 'team') fail('plan is not team');
    if (typeof cfg.workspace !== 'string' || !HEX64.test(cfg.workspace)) fail('bad workspace fingerprint');
    return cfg;
  }
  // v2: account-profile config. Team needs a workspace fingerprint; any other plan needs a verified identity
  // and a named profile.
  if (cfg.plan !== 'team' && !PERSONAL_PLANS.has(cfg.plan)) fail('unsupported plan');
  if (cfg.workspace !== null && (typeof cfg.workspace !== 'string' || !HEX64.test(cfg.workspace))) fail('bad workspace fingerprint');
  if (cfg.identity !== null && (typeof cfg.identity !== 'string' || !HEX64.test(cfg.identity))) fail('bad identity fingerprint');
  if (typeof cfg.profileId !== 'string' || !(cfg.profileId === 'default' || NAMED_PROFILE.test(cfg.profileId))) fail('bad profileId');
  if (typeof cfg.profileLabel !== 'string' || !cfg.profileLabel || cfg.profileLabel.length > 40) fail('bad profileLabel');
  if (cfg.plan === 'team') {
    if (cfg.workspace === null) fail('bad workspace fingerprint');
  } else {
    if (cfg.identity === null) fail('personal plan without identity fingerprint');
    if (!NAMED_PROFILE.test(cfg.profileId)) fail('personal plan requires a named account profile');
  }
  return cfg;
}

function writeConfig(file, cfg, replace) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dst = fs.lstatSync(dir);
  if (dst.isSymbolicLink() || !dst.isDirectory()) throw new CliError(`Config directory ${dir} is not a real directory; refusing to write.`);
  if ((dst.mode & 0o022) !== 0) throw new CliError(`Config directory ${dir} is writable by group/other; a human should chmod 700 it, then rerun configure.`);
  let st = null;
  try { st = fs.lstatSync(file); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  if (st) {
    if (st.isSymbolicLink() || !st.isFile()) throw new CliError(`Config path ${file} is a symlink or not a regular file; refusing to write.`);
    if (!replace) throw new CliError(`Config already exists at ${file}; rerun with --replace to overwrite it.`);
  }
  const c = fs.constants;
  let fd;
  try {
    fd = fs.openSync(file, c.O_WRONLY | c.O_CREAT | c.O_TRUNC | (c.O_NOFOLLOW ?? 0), 0o600);
  } catch (err) {
    throw new CliError(`Cannot write config at ${file} (${err.code ?? err.message}); refusing to follow symlinks.`);
  }
  try {
    fs.writeFileSync(fd, JSON.stringify(cfg, null, 2) + '\n');
    fs.fchmodSync(fd, 0o600);
  } finally { fs.closeSync(fd); }
  fs.chmodSync(file, 0o600);
}

function runUrl(port, id) { return `http://127.0.0.1:${port}/#managed/${id}`; }

async function call(deps, req, { start = false } = {}) {
  let res;
  try { res = await deps.transport(req); } catch (err) {
    if (start) throw new CliError(`Request to Workstreams failed (${clip(err?.message ?? err, 200)}); ${RECONCILE}.`);
    throw new CliError(`Cannot reach Workstreams on 127.0.0.1 (${clip(err?.message ?? err, 200)}); is the server running on WORKSTREAMS_PORT?`);
  }
  const status = res?.status;
  if (!Number.isInteger(status) || status < 200 || status >= 300) {
    const msg = res?.body && typeof res.body.error === 'string' ? res.body.error : `HTTP ${status}`;
    if (start && !(status >= 400 && status < 500)) {
      throw new CliError(`Workstreams start returned ${clip(msg, 300)}; ${RECONCILE}.`);
    }
    throw new CliError(`Workstreams error: ${clip(msg, 300)}`);
  }
  return res.body;
}

async function getRun(deps, id) {
  const body = await call(deps, { method: 'GET', path: `/api/managed/runs/${id}` });
  if (!body || typeof body !== 'object' || !body.run || typeof body.run !== 'object') throw new CliError('Workstreams returned an unexpected run response.');
  return body;
}

// detail.dialogue (managed-store dialogue()) is ascending [{seq, role:'user'|'lead', at, text}].
// Pick the highest-seq entry for the given roles; without comparable seqs, the later entry wins.
function latestByRole(dialogue, roles) {
  let best = null;
  for (const e of dialogue) {
    if (!e || typeof e !== 'object' || !roles.has(e.role) || typeof e.text !== 'string') continue;
    if (!best || !(Number.isFinite(best.seq) && Number.isFinite(e.seq)) || e.seq >= best.seq) best = e;
  }
  return best ? { text: clip(best.text, 2000), at: typeof best.at === 'string' ? best.at : null } : null;
}

export function summarize(detail, port) {
  const run = detail.run;
  const agents = Array.isArray(run.agents) ? run.agents : [];
  const active = a => a && (a.status === 'running' || a.status === 'working');
  const current = agents.find(a => active(a) && a.role !== 'lead') ?? agents.find(active) ?? null;
  const dialogue = Array.isArray(detail.dialogue) ? detail.dialogue : [];
  const ev = run.evidence && typeof run.evidence === 'object' ? run.evidence : null;
  return {
    id: run.id,
    title: run.title ?? null,
    status: run.status,
    state: classifyRun(run),
    url: runUrl(port, run.id),
    reason: run.reason ?? null,
    currentTask: current ? {
      agentId: current.id, role: current.role,
      ...(typeof current.title === 'string' ? { title: clip(current.title, 200) } : {}),
      assignment: clip(current.assignment ?? '', 300),
    } : null,
    running: agents.some(active),
    pendingDecisions: pendingDecisions(run).map(d => ({ id: d.id, kind: d.kind, text: clip(d.text ?? '', 2000) })),
    pendingHostRequests: pendingHostRequests(run).map(h => ({ id: h.id, kind: h.kind })),
    latestLeadMessage: latestByRole(dialogue, LEAD_ROLES),
    latestDirection: latestByRole(dialogue, USER_ROLES),
    completion: run.completion && typeof run.completion === 'object' ? run.completion : null,
    evidence: ev ? { ok: ev.ok ?? null, head: ev.head ?? null, reason: ev.reason ?? null, stale: ev.stale ?? null } : null,
    updatedAt: run.updatedAt ?? null,
    profile: profileOf(run),
  };
}

async function readStdin(stdin) {
  if (stdin == null) throw new CliError('--goal-stdin given but no stdin is available.');
  if (typeof stdin === 'string') return stdin;
  let text = '';
  for await (const chunk of stdin) text += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
  return text;
}

function gitToplevel(deps) {
  const run = deps.execFile ?? nodeExecFile;
  return new Promise((resolve, reject) => {
    run('git', ['rev-parse', '--show-toplevel'], { cwd: deps.cwd, shell: false, timeout: 10_000 }, (err, stdout) => {
      if (err) return reject(new CliError('Not inside a Git repository; pass --repo <path>.'));
      resolve(String(stdout).trim());
    });
  });
}

const NAMED_SOURCE_HINT = 'a human should start a run on a named Claude account profile in the app, confirm included-only usage, then configure from that run';

// Builds the owner config from a source run. v1 (exactly as before) for legacy team runs without a profile;
// v2 when the source run records an account profile. Non-team sources need a verified identity and named profile.
function configFromRun(run, id, now) {
  const account = run.providerAccount;
  if (!account || typeof account !== 'object') throw new CliError('Source run is not bound to a Claude Team subscription; choose a run started with Team billing.');
  const hasProfile = run.profileId !== undefined && run.profileId !== null;
  if (hasProfile && (typeof run.profileId !== 'string' || !(run.profileId === 'default' || NAMED_PROFILE.test(run.profileId)))) {
    throw new CliError('Source run has an invalid account profile; choose another run.');
  }
  if (account.plan === 'team') {
    if (typeof account.workspace !== 'string' || !HEX64.test(account.workspace)) throw new CliError('Source run has no valid workspace fingerprint; choose another run.');
  } else {
    if (!PERSONAL_PLANS.has(account.plan) || typeof account.identity !== 'string' || !HEX64.test(account.identity) || !hasProfile || !NAMED_PROFILE.test(run.profileId)) {
      throw new CliError(`Source run is not bound to a Claude Team subscription or an identity-verified named account profile; ${NAMED_SOURCE_HINT}.`);
    }
    if (account.workspace !== undefined && account.workspace !== null && (typeof account.workspace !== 'string' || !HEX64.test(account.workspace))) {
      throw new CliError('Source run has an invalid workspace fingerprint; choose another run.');
    }
  }
  if (run.includedOnlyConfirmed !== true) throw new CliError('Source run was not started with included-only billing confirmed by the owner; choose another run.');
  const configuredAt = new Date(now).toISOString();
  const fableIncludedConfirmed = run.fableIncludedConfirmed === true;
  if (!hasProfile) {
    return { version: 1, reuseSubscriptionFromRunId: id, plan: 'team', workspace: account.workspace, fableIncludedConfirmed, configuredAt };
  }
  const profile = profileOf(run);
  const identity = typeof account.identity === 'string' && HEX64.test(account.identity) ? account.identity : null;
  return {
    version: 2,
    reuseSubscriptionFromRunId: id,
    plan: account.plan,
    workspace: typeof account.workspace === 'string' && HEX64.test(account.workspace) ? account.workspace : null,
    identity,
    profileId: profile.id,
    profileLabel: profile.label ?? profile.id,
    fableIncludedConfirmed,
    configuredAt,
  };
}

const configProfile = cfg => (cfg.version === 2 ? { id: cfg.profileId, label: cfg.profileLabel } : null);

async function ownerVerificationAction(args,deps,action){
  const {opts,pos}=parseArgs(args,{flags:{file:'value','confirm-owner':'bool',account:'value'},positionals:1});
  const id=requireUuid(pos[0]);loadConfig(configPath(deps,opts.account));
  if(opts['confirm-owner']!==true||!opts.file)throw new CliError('Human-only operation: provide --file and --confirm-owner.');
  const file=path.resolve(deps.cwd,opts.file);
  let data;
  try{if(fs.statSync(file).size>200000)throw Error('too big');data=JSON.parse(fs.readFileSync(file,'utf8'));}catch{throw new CliError('Read a bounded JSON owner verification file.');}
  if(!data||typeof data!=='object'||Array.isArray(data))throw new CliError('Expected a JSON owner verification object.');
  const run=await call(deps,{method:'POST',path:'/api/managed/runs/'+id+'/'+action,body:{...data,confirmed:true}});
  return {out:{id:run.id,status:run.status}};
}

const commands = {
  async configure(args, deps, port) {
    const { opts } = parseArgs(args, { flags: { 'from-run': 'value', replace: 'bool', account: 'value' } });
    if (!opts['from-run']) throw new CliError('configure needs --from-run <uuid> (human-only step).');
    const id = requireUuid(opts['from-run']);
    const file = configPath(deps, opts.account);
    // Fail before any request if we could not write anyway.
    let st = null;
    try { st = fs.lstatSync(file); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    if (st && (st.isSymbolicLink() || !st.isFile())) throw new CliError(`Config path ${file} is a symlink or not a regular file; refusing to write.`);
    if (st && !opts.replace) throw new CliError(`Config already exists at ${file}; rerun with --replace to overwrite it.`);
    const { run } = await getRun(deps, id);
    const cfg = configFromRun(run, id, deps.now());
    writeConfig(file, cfg, opts.replace === true);
    const out = { configPath: file, reuseSubscriptionFromRunId: id, plan: cfg.plan, fableIncludedConfirmed: cfg.fableIncludedConfirmed, url: runUrl(port, id) };
    if (cfg.version === 2) out.profile = configProfile(cfg);
    return { out };
  },

  async start(args, deps, port) {
    const { opts } = parseArgs(args, { flags: {
      goal: 'value', 'goal-file': 'value', 'goal-stdin': 'bool', repo: 'value', title: 'value', guidance: 'value',
      check: 'multi', 'lead-model': 'value', 'implementor-model': 'value', account: 'value',
    } });
    const sources = ['goal', 'goal-file', 'goal-stdin'].filter(k => opts[k] !== undefined);
    if (sources.length !== 1) throw new CliError('start needs exactly one of --goal, --goal-file or --goal-stdin.');
    if (!opts.check || opts.check.length === 0) throw new CliError('start needs at least one --check \'<JSON string array>\'.');
    if (opts.check.length > 8) throw new CliError('At most 8 --check options are allowed.');
    const checks = opts.check.map(parseCheck);
    for (const k of ['lead-model', 'implementor-model']) {
      if (opts[k] !== undefined && !MODELS.has(opts[k])) throw new CliError(`--${k} must be one of sonnet, opus, haiku, fable.`);
    }
    const cfg = loadConfig(configPath(deps, opts.account));
    const leadModel = opts['lead-model'] ?? (cfg.fableIncludedConfirmed ? 'fable' : 'opus');
    const implementorModel = opts['implementor-model'] ?? 'opus';
    if ((leadModel === 'fable' || implementorModel === 'fable') && !cfg.fableIncludedConfirmed) {
      throw new CliError('Fable was requested but the owner config does not confirm Fable is included; use another model or have a human reconfigure from a Fable-confirmed run.');
    }
    let goal;
    if (opts.goal !== undefined) goal = opts.goal;
    else if (opts['goal-file'] !== undefined) {
      try { goal = fs.readFileSync(path.resolve(deps.cwd, opts['goal-file']), 'utf8'); } catch { throw new CliError(`Cannot read --goal-file ${opts['goal-file']}.`); }
    } else goal = await readStdin(deps.stdin);
    goal = String(goal).trim();
    if (!goal) throw new CliError('Goal is empty.');
    const repo = opts.repo !== undefined ? path.resolve(deps.cwd, opts.repo) : path.resolve(deps.cwd, await gitToplevel(deps));
    let rst;
    try { rst = fs.statSync(repo); } catch { rst = null; }
    if (!rst || !rst.isDirectory()) throw new CliError(`Repository path ${repo} is not an existing directory.`);
    let title = opts.title !== undefined ? opts.title.trim() : goal.split(/\r?\n/)[0].trim();
    title = clip(title, 100);
    if (!title) throw new CliError('Title is empty.');
    const body = { title, goal };
    if (opts.guidance !== undefined) body.guidance = opts.guidance;
    Object.assign(body, { path: repo, checks, leadModel, implementorModel, reuseSubscriptionFromRunId: cfg.reuseSubscriptionFromRunId });
    if (cfg.version === 2) body.profileId = cfg.profileId;
    const res = await call(deps, { method: 'POST', path: '/api/managed/runs', body }, { start: true });
    const run = res && typeof res === 'object' && res.run && typeof res.run === 'object' ? res.run : res;
    if (!run || typeof run.id !== 'string' || !UUID.test(run.id)) {
      throw new CliError(`Workstreams returned no run id; ${RECONCILE}.`);
    }
    return { out: { id: run.id, title: run.title ?? title, status: run.status ?? null, state: classifyRun(run), url: runUrl(port, run.id), reuseSubscriptionFromRunId: cfg.reuseSubscriptionFromRunId, profile: profileOf(run) ?? configProfile(cfg) } };
  },

  async list(args, deps, port) {
    const { opts } = parseArgs(args, { flags: { account: 'value' } });
    loadConfig(configPath(deps, opts.account));
    const body = await call(deps, { method: 'GET', path: '/api/managed/runs' });
    if (!Array.isArray(body)) throw new CliError('Workstreams returned an unexpected list response.');
    const runs = body.filter(r => r && typeof r === 'object' && typeof r.status === 'string' && Array.isArray(r.agents) && typeof r.id === 'string');
    return { out: runs.map(r => ({ id: r.id, title: r.title ?? null, status: r.status, state: classifyRun(r), url: runUrl(port, r.id), updatedAt: r.updatedAt ?? null, profile: profileOf(r) })) };
  },

  async status(args, deps, port) {
    const { opts, pos } = parseArgs(args, { flags: { account: 'value' }, positionals: 1 });
    const id = requireUuid(pos[0]);
    loadConfig(configPath(deps, opts.account));
    return { out: summarize(await getRun(deps, id), port) };
  },

  async message(args, deps, port) {
    const { opts, pos } = parseArgs(args, { flags: { text: 'value', account: 'value' }, positionals: 1 });
    const id = requireUuid(pos[0]);
    if (typeof opts.text !== 'string' || !opts.text.trim()) throw new CliError('message needs --text <text>.');
    loadConfig(configPath(deps, opts.account));
    const res = await call(deps, { method: 'POST', path: `/api/managed/runs/${id}/direction`, body: { text: opts.text } });
    // The server returns the run copy; a {run} wrapper is tolerated.
    const run = res && typeof res === 'object' && res.run && typeof res.run === 'object' ? res.run : (res && typeof res === 'object' ? res : {});
    const directionId = Array.isArray(run.direction) ? (run.direction.at(-1)?.id ?? null) : null;
    return { out: { id: run.id ?? id, status: run.status ?? null, state: run.status ? classifyRun(run) : null, url: runUrl(port, run.id ?? id), directionId, text: opts.text } };
  },

  async verification(args,deps){
    const {opts,pos}=parseArgs(args,{flags:{account:'value'},positionals:1});
    const id=requireUuid(pos[0]);loadConfig(configPath(deps,opts.account));
    return {out:await call(deps,{method:'GET',path:'/api/managed/runs/'+id+'/verification'})};
  },
  async 'replace-checks'(args,deps){
    return ownerVerificationAction(args,deps,'checks');
  },
  async 'record-host-verification'(args,deps){
    return ownerVerificationAction(args,deps,'verification-result');
  },
  async wait(args, deps, port) {
    const { opts, pos } = parseArgs(args, { flags: { timeout: 'value', account: 'value' }, positionals: 1 });
    const id = requireUuid(pos[0]);
    let timeout = 60;
    if (opts.timeout !== undefined) {
      if (!/^[0-9]{1,6}$/.test(opts.timeout) || Number(opts.timeout) < 1 || Number(opts.timeout) > 86400) {
        throw new CliError('--timeout must be an integer number of seconds from 1 to 86400.');
      }
      timeout = Number(opts.timeout);
    }
    loadConfig(configPath(deps, opts.account));
    const deadline = deps.now() + timeout * 1000;
    for (;;) {
      const detail = await getRun(deps, id);
      const summary = summarize(detail, port);
      if (summary.state === 'done') return { out: summary, code: 0 };
      if (summary.state === 'attention') return { out: { ...summary, attention: attentionReason(detail.run) }, code: 2 };
      const remaining = deadline - deps.now();
      if (remaining <= 0) return { out: { ...summary, timedOut: true }, code: 3 };
      await deps.sleep(Math.min(2000, remaining));
    }
  },
};

export async function main(argv, deps = {}) {
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const d = {
    env, stdout, stderr,
    stdin: 'stdin' in deps ? deps.stdin : process.stdin,
    cwd: deps.cwd ?? process.cwd(),
    sleep: deps.sleep ?? (ms => new Promise(r => setTimeout(r, ms))),
    now: deps.now ?? Date.now,
    homedir: deps.homedir ?? (() => env.HOME || os.homedir()),
    execFile: deps.execFile,
    transport: deps.transport,
  };
  const errLine = msg => stderr.write(`workstreams: ${String(msg).replace(/[\r\n]+/g, ' ')}\n`);
  const args = Array.isArray(argv) ? argv.map(String) : [];
  const [cmd, ...rest] = args;
  if (cmd === undefined) { stderr.write(USAGE); return 1; }
  // Help: as the command, or as the first token after a command (never as an option value).
  if (cmd === '--help' || cmd === '-h' || cmd === 'help' || rest[0] === '--help' || rest[0] === '-h') { stdout.write(USAGE); return 0; }
  const handler = Object.hasOwn(commands, cmd) ? commands[cmd] : null;
  if (!handler) { errLine(`Unknown command "${clip(cmd, 80)}". Run \`workstreams --help\`.`); return 1; }
  try {
    const port = parsePort(env.WORKSTREAMS_PORT);
    d.transport ??= makeHttpTransport({ port });
    const { out, code = 0 } = await handler(rest, d, port);
    stdout.write(JSON.stringify(out, null, 2) + '\n');
    return code;
  } catch (err) {
    if (err instanceof CliError) { errLine(err.message); return err.code; }
    errLine(`Unexpected error: ${clip(err?.message ?? err, 300)}`);
    return 1;
  }
}

const invokedDirectly = (() => {
  try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
})();
if (invokedDirectly) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; });
}
