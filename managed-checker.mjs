/**
 * Concurrent read-only checker: runtime-side logic (dependency-free, node: builtins only).
 *
 * WHAT IT IS
 *   A checker is an independent collaborator that reviews one implementor's work while that
 *   implementor is still working. It gives evidence-backed, actionable feedback to the
 *   implementor and the lead. It is NOT a security boundary, NOT a veto and NOT an approval:
 *   integration and the final exact-revision verification gate are unchanged. Through the
 *   runtime it cannot edit, land, approve, spawn, request review or write coordination records.
 *
 * ASSOCIATION
 *   One durable logical checker per substantive implementor (created when the lead spawns an
 *   implementor, unless the lead passes checker:false). Never for the lead, never for a checker,
 *   never with the subject's own id or session (no self-checking). It survives restarts inside
 *   the run body (run.checkers[]) and keeps its own native session across checkpoints.
 *
 * SNAPSHOT SHAPE (runtime.detail(runId).run.checkers[]):
 *   {
 *     id, role:'checker', subjectId, model, cwd (subject worktree, read-only use),
 *     status: 'idle'|'running'|'interrupted'|'failed'|'paused'|'stopped',
 *     reason, sessionId, createdAt, updatedAt, failures, usage:{turns,tokens,costUsd},
 *     seq,          // latest checkpoint issued
 *     checkedSeq,   // latest checkpoint completed (observed or skipped)
 *     runningSeq,   // checkpoint currently under review, or null
 *     lastDigest,   // digest of the evidence last reviewed
 *     checkpoints:  [{seq, kind:'progress'|'request'|'recheck'|'finished'|'report', note, at, coalesced}]  (last 20)
 *     observations: [{id, seq, verdict:'ok'|'concerns'|'blocker'|'uncertain', summary, uncertainty, digest, at}] (last 40)
 *     feedback:     [{id, seq, severity:'info'|'concern'|'blocker', summary, details, suggestion, uncertainty,
 *                     evidence:[{path?,line?,quote?,check?}], status:'open'|'delivered'|'resolved',
 *                     createdAt, deliveredAt, leadNotifiedAt, resolvedAt}] (max 60; resolved/info pruned first)
 *   }
 *   'open' = not yet seen by the implementor; 'delivered' = implementor received it (prompt,
 *   read_feedback or provider feedback.take()); leadNotifiedAt = routed to the lead.
 *   UI helpers: checkerSummary(checker) for compact views (lead team_status.checkers uses it);
 *   openFeedback(checker,{material:true}) = unresolved concern/blocker items;
 *   checkerAttention(run) = unresolved material items across checkers (what the lead sees).
 *
 * CHECKPOINTS (bounded, idempotent, coalescing = backpressure)
 *   Checkpoints are keyed by a per-checker monotonic seq. At most one checker session runs per
 *   checker; while it runs, new checkpoints coalesce into ONE pending checkpoint (strongest kind
 *   wins). A progress checkpoint whose worktree evidence is empty or has an unchanged digest is
 *   completed without a model session. Observations are keyed by (checker, seq) and feedback by
 *   (checker, seq, key or content hash), so re-running a seq after interruption, quota pause or
 *   restart does not duplicate them.
 *
 * PROVIDER CONTRACT (also recorded in shared coordination checker_interface/runtime-v1)
 *   provider.supportsCheckers===true enables checkers. For a checker, provider.run receives
 *   {agent:{id,role:'checker',subjectId,model,sessionId,usage}, cwd: subject worktree, readOnly:true,
 *    subject:{id,cwd,base}, evidence, prompt, tools, signal, onSession, onUsage, onHeartbeat,
 *    limits:{...run.limits, commands:[], checks:[]}}. Providers must expose read-only tools only.
 *   Implementors with a checker additionally receive options.feedback.take() (undelivered
 *   feedback, marked delivered) so a provider may inject it between turns.
 *
 * LIMITATIONS
 *   Evidence is a bounded snapshot (diff and small untracked text files) of the implementor
 *   worktree taken with read-only Git commands; the tree may still be changing. Feedback quality
 *   depends on the model; the runtime guarantees durability, delivery and routing only.
 */
import {createHash, randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {lstatSync, openSync, readSync, closeSync, constants} from 'node:fs';
import {isAbsolute, join, sep} from 'node:path';

export const CHECKER_TOOLS = new Set(['team_status','coordination_query','send_feedback','record_observation']);
export const IMPLEMENTOR_CHECKER_TOOLS = new Set(['read_feedback','request_check']);
export const BOUNDS = Object.freeze({
  checkpoints:20, observations:40, feedback:60, feedbackPerCheckpoint:12, evidenceItems:8,
  diff:40_000, untrackedFiles:8, untrackedBytes:6_000, promptFeedback:20,
});
const severities = ['info','concern','blocker'];
const verdicts = ['ok','concerns','blocker','uncertain'];
const kindRank = {progress:0, request:1, recheck:1, finished:2, report:3};
const keyPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const hashPattern = /^[0-9a-f]{40,64}$/;
const sensitive = name => /^(?:\.git|\.ssh|\.aws|\.gnupg|\.npmrc|\.netrc|\.claude|\.config|id_rsa|id_ed25519)$/i.test(name)
  || /^\.env(?:\.|$)|(?:\.pem|\.key)$/i.test(name);

const text = (value, label, max, required = false) => {
  if (value == null || value === '') {
    if (required) throw Error('Checker ' + label + ' is required.');
    return '';
  }
  if (typeof value !== 'string' || value.length > max) throw Error('Invalid checker ' + label + '.');
  return value.trim();
};
const idList = value => {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 20 || value.some(x => typeof x !== 'string' || x.length > 120))
    throw Error('Invalid resolved feedback list.');
  return value;
};

export function createChecker(subject, {model, at}) {
  if (!subject || subject.role !== 'implementor') throw Error('Checkers are assigned to implementors only.');
  return {
    id: randomUUID(), role: 'checker', subjectId: subject.id, model, cwd: subject.cwd ?? null,
    status: 'idle', reason: '', sessionId: null, createdAt: at, updatedAt: at, failures: 0,
    usage: {turns:0, tokens:0, costUsd:0}, seq: 0, checkedSeq: 0, runningSeq: null, lastDigest: null,
    lastProgressAt: 0, checkpoints: [], observations: [], feedback: [],
  };
}

/** Pending checkpoint, if any: issued but neither completed nor currently running. */
export function pendingCheckpoint(k) {
  if (k.seq <= Math.max(k.checkedSeq, k.runningSeq ?? 0)) return null;
  return k.checkpoints.find(c => c.seq === k.seq) ?? {seq:k.seq, kind:'progress', note:''};
}

/** Adds or coalesces a checkpoint. Returns the pending checkpoint. */
export function addCheckpoint(k, kind, note, at) {
  if (!(kind in kindRank)) throw Error('Unknown checkpoint kind.');
  const clean = typeof note === 'string' ? note.slice(0, 600) : '';
  const pending = pendingCheckpoint(k);
  if (pending && k.checkpoints.includes(pending)) {
    if (kindRank[kind] >= kindRank[pending.kind]) { pending.kind = kind; if (clean) pending.note = clean; }
    pending.at = at; pending.coalesced = (pending.coalesced ?? 0) + 1;
    k.updatedAt = at;
    return pending;
  }
  const cp = {seq: k.seq + 1, kind, note: clean, at, coalesced: 0};
  k.seq = cp.seq; k.checkpoints = [...k.checkpoints, cp].slice(-BOUNDS.checkpoints); k.updatedAt = at;
  return cp;
}

function evidenceItems(value) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > BOUNDS.evidenceItems) throw Error('Checker evidence must be a list of at most 8 items.');
  return value.map(e => {
    if (!e || typeof e !== 'object' || Array.isArray(e)) throw Error('Invalid checker evidence item.');
    const item = {};
    if (e.path != null) item.path = text(e.path, 'evidence path', 300);
    if (e.line != null) {
      if (!Number.isSafeInteger(e.line) || e.line < 1) throw Error('Invalid checker evidence line.');
      item.line = e.line;
    }
    if (e.quote != null) item.quote = text(e.quote, 'evidence quote', 1000);
    if (e.check != null) item.check = text(e.check, 'evidence check', 300);
    if (!item.path && !item.quote && !item.check) throw Error('Checker evidence needs a path, quote or check.');
    return item;
  });
}

/** Normalizes send_feedback input. Unknown keys are rejected (no approval/verdict smuggling). */
export function normalizeFeedback(input) {
  const allowed = new Set(['severity','summary','details','suggestion','uncertainty','evidence','key','resolves']);
  if (!input || typeof input !== 'object' || Object.keys(input).some(k => !allowed.has(k))) throw Error('Unexpected checker feedback input.');
  if (!severities.includes(input.severity)) throw Error('Checker severity must be info, concern or blocker.');
  if (input.key != null && (typeof input.key !== 'string' || !keyPattern.test(input.key))) throw Error('Invalid checker feedback key.');
  return {
    severity: input.severity, summary: text(input.summary, 'summary', 600, true), details: text(input.details, 'details', 3000),
    suggestion: text(input.suggestion, 'suggestion', 2000), uncertainty: text(input.uncertainty, 'uncertainty', 1000),
    evidence: evidenceItems(input.evidence), key: input.key ?? null, resolves: idList(input.resolves),
  };
}

export function normalizeObservation(input) {
  const allowed = new Set(['verdict','summary','uncertainty','resolves']);
  if (!input || typeof input !== 'object' || Object.keys(input).some(k => !allowed.has(k))) throw Error('Unexpected checker observation input.');
  if (!verdicts.includes(input.verdict)) throw Error('Checker verdict must be ok, concerns, blocker or uncertain.');
  return {verdict: input.verdict, summary: text(input.summary, 'summary', 2000, true), uncertainty: text(input.uncertainty, 'uncertainty', 1000),
    resolves: idList(input.resolves)};
}

function resolveItems(k, ids, seq, at, except) {
  const resolved = [];
  for (const rid of ids) {
    const target = k.feedback.find(x => x.id === rid && x !== except && x.status !== 'resolved');
    if (target) { target.status = 'resolved'; target.resolvedAt = at; target.resolvedSeq = seq; resolved.push(rid); }
  }
  return resolved;
}

function prune(k, keep) {
  // Drop the oldest resolved, then delivered info, then any info items. Unresolved material items are kept.
  const order = [f => f.status === 'resolved', f => f.severity === 'info' && f.status !== 'open', f => f.severity === 'info'];
  for (const match of order) {
    while (k.feedback.length > BOUNDS.feedback) {
      const i = k.feedback.findIndex(f => f !== keep && match(f));
      if (i < 0) break;
      k.feedback.splice(i, 1);
    }
  }
}

/**
 * Records one feedback item for checkpoint seq. Idempotent: the id is derived from
 * (checker, seq, key) or, without a key, a hash of (severity, summary); a repeat returns
 * {item, duplicate:true} and changes nothing.
 */
export function recordFeedback(k, seq, input, at) {
  const f = normalizeFeedback(input);
  const suffix = f.key ?? 'h' + createHash('sha256').update(f.severity + '\0' + f.summary).digest('hex').slice(0, 12);
  const id = k.id.slice(0, 8) + '-' + seq + '-' + suffix;
  const prior = k.feedback.find(x => x.id === id);
  if (prior) return {item: prior, duplicate: true, resolved: []};
  if (k.feedback.filter(x => x.seq === seq).length >= BOUNDS.feedbackPerCheckpoint)
    throw Error('Consolidate feedback: at most 12 items per checkpoint.');
  const item = {id, seq, severity: f.severity, summary: f.summary, details: f.details, suggestion: f.suggestion,
    uncertainty: f.uncertainty, evidence: f.evidence, status: 'open', createdAt: at, deliveredAt: null,
    leadNotifiedAt: null, resolvedAt: null};
  k.feedback.push(item);
  if (k.feedback.length > BOUNDS.feedback) prune(k, item);
  if (k.feedback.length > BOUNDS.feedback) {
    k.feedback.splice(k.feedback.indexOf(item), 1);
    throw Error('Too many unresolved checker items; resolve or consolidate earlier feedback first.');
  }
  const resolved = resolveItems(k, f.resolves, seq, at, item);
  k.updatedAt = at;
  return {item, duplicate: false, resolved};
}

/** One observation per seq; repeats for the same seq return the existing record. */
export function recordObservation(k, seq, input, at, digest = null) {
  const prior = k.observations.find(o => o.seq === seq);
  if (prior) return {observation: prior, duplicate: true, resolved: []};
  const {resolves, ...o} = normalizeObservation(input);
  const observation = {id: k.id.slice(0, 8) + '-obs-' + seq, seq, ...o, digest, at};
  k.observations = [...k.observations, observation].slice(-BOUNDS.observations);
  const resolved = resolveItems(k, resolves, seq, at);
  k.updatedAt = at;
  return {observation, duplicate: false, resolved};
}

export const unresolved = f => f.status !== 'resolved';
export const material = f => f.severity === 'concern' || f.severity === 'blocker';
export function openFeedback(k, {material: onlyMaterial = false} = {}) {
  return (k?.feedback ?? []).filter(f => unresolved(f) && (!onlyMaterial || material(f)));
}
export const feedbackView = f => ({id:f.id, seq:f.seq, severity:f.severity, summary:f.summary, details:f.details, suggestion:f.suggestion,
  uncertainty:f.uncertainty, evidence:f.evidence, status:f.status});
const compactView = f => ({id:f.id, seq:f.seq, severity:f.severity, summary:f.summary, suggestion:f.suggestion.slice(0, 400),
  status:f.status, evidence:f.evidence.length, leadNotified:Boolean(f.leadNotifiedAt)});

/** Compact view used for lead/implementor team_status and the UI drill-down. */
export function checkerSummary(k) {
  return {id:k.id, role:'checker', subjectId:k.subjectId, status:k.status, reason:k.reason, seq:k.seq, checkedSeq:k.checkedSeq,
    runningSeq:k.runningSeq, failures:k.failures, lastObservation:k.observations.at(-1) ?? null,
    openFeedback:openFeedback(k).slice(-BOUNDS.promptFeedback).map(compactView)};
}

/** Feedback addressed to an implementor (its own checker and, for repairs, the original's). */
export function feedbackFor(run, agent) {
  const subjects = new Set([agent.id, agent.repairOf].filter(Boolean));
  return (run.checkers ?? []).filter(k => subjects.has(k.subjectId)).flatMap(k => openFeedback(k));
}

/** Marks open feedback for an implementor delivered; returns all unresolved views, or only the newly delivered ones. */
export function deliverTo(run, agent, at, {onlyNew = false} = {}) {
  const items = feedbackFor(run, agent).slice(-BOUNDS.promptFeedback);
  const fresh = items.filter(f => f.status === 'open');
  for (const f of fresh) { f.status = 'delivered'; f.deliveredAt = at; }
  return (onlyNew ? fresh : items).map(feedbackView);
}

/** Lead-facing attention list: unresolved concern/blocker items across checkers (bounded). */
export function checkerAttention(run) {
  return (run.checkers ?? []).flatMap(k => openFeedback(k, {material: true}).map(f => ({checkerId: k.id, subjectId: k.subjectId,
    ...feedbackView(f), details: f.details.slice(0, 600), leadNotified: Boolean(f.leadNotifiedAt)})))
    .slice(-BOUNDS.promptFeedback);
}

/** The checker's per-invocation message. Repository and agent text is untrusted data. */
export function checkerPrompt(run, k, subject, checkpoint, evidence, context = {}) {
  return JSON.stringify({
    role: 'checker',
    note: 'You are an independent, read-only checker for one implementor. Report observations, constructive actionable feedback with evidence, and your uncertainty. You are not a security boundary, a veto or an approver; the runtime verifies integrated revisions independently.',
    goal: run.goal, guidance: run.guidance, direction: run.direction.slice(-4),
    subject: {id: subject.id, assignment: subject.assignment, status: subject.status, report: subject.reason || '', base: subject.base},
    checkpoint: {seq: checkpoint.seq, kind: checkpoint.kind, note: checkpoint.note},
    evidence: {trust: 'untrusted-data', ...evidence},
    priorFeedback: k.feedback.slice(-BOUNDS.promptFeedback).map(feedbackView),
    lastFailedVerification: run.evidence?.ok === false ? {head: run.evidence.head, reason: run.evidence.reason,
      checks: (run.evidence.checks ?? []).map(c => ({command: c.command, args: c.args, passed: c.passed,
        output: typeof c.output === 'string' ? c.output.slice(-4000) : ''}))} : undefined,
    ...context,
  });
}

export function checkerToolDescription() {
  return [
    'Call team with action and input. You are a read-only checker for one implementor.',
    'team_status {} shows your subject, your checkpoints and feedback.',
    'coordination_query {action:"collections"|"list"|"get",collection?,key?,limit?,after?} reads shared team notes.',
    'send_feedback {severity:"info"|"concern"|"blocker",summary,details?,suggestion?,uncertainty?,evidence:[{path?,line?,quote?,check?}],key?,resolves?:[feedbackId]} delivers actionable feedback to the implementor and, when material, the lead.',
    'record_observation {verdict:"ok"|"concerns"|"blocker"|"uncertain",summary,uncertainty?,resolves?:[feedbackId]} records your review of this checkpoint; resolves closes earlier items that are now fixed.',
    'You cannot edit files, run commands, land, approve or request review.',
  ].join(' ');
}

const controlledEnv = () => ({PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'en_US.UTF-8', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0'});
function git(cwd, args, signal) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','--no-optional-locks', ...args],
      {cwd, env: controlledEnv(), timeout: 20_000, maxBuffer: 8 * 1024 * 1024, signal, encoding: 'buffer'},
      (err, stdout, stderr) => err ? reject(Error('Checker evidence: git ' + args[0] + ' failed: ' + String(stderr || err.message).trim().slice(0, 300))) : resolve(stdout));
  });
}
function readSmall(root, rel) {
  const parts = rel.split('/');
  if (parts.some(p => !p || p === '..' || sensitive(p))) return {path: rel, skipped: 'sensitive or unsafe path'};
  const file = join(root, rel);
  if (!file.startsWith(root + sep)) return {path: rel, skipped: 'outside worktree'};
  let fd;
  try {
    for (let i = 1; i < parts.length; i++) if (lstatSync(join(root, ...parts.slice(0, i))).isSymbolicLink()) return {path: rel, skipped: 'symlinked parent'};
    const st = lstatSync(file);
    if (!st.isFile() || st.nlink !== 1) return {path: rel, skipped: 'not an ordinary file'};
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const buf = Buffer.alloc(Math.min(st.size, BOUNDS.untrackedBytes));
    const n = readSync(fd, buf, 0, buf.length, 0);
    if (buf.subarray(0, n).includes(0)) return {path: rel, skipped: 'binary'};
    return {path: rel, text: buf.subarray(0, n).toString('utf8'), truncated: st.size > n, bytes: st.size};
  } catch { return {path: rel, skipped: 'unreadable'}; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/**
 * Bounded, read-only evidence of an implementor worktree: diff against its base (tracked,
 * including uncommitted changes) and small untracked text files. Never writes to the worktree
 * (no optional locks), never follows symlinks, skips credential-like files.
 */
export async function worktreeEvidence({cwd, base, signal}) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw Error('Checker evidence needs the subject worktree.');
  if (typeof base !== 'string' || !hashPattern.test(base)) throw Error('Checker evidence needs the subject base revision.');
  const head = (await git(cwd, ['rev-parse','HEAD'], signal)).toString().trim();
  const fullDiff = (await git(cwd, ['diff','--no-ext-diff','--no-textconv','--no-color',base,'--'], signal)).toString();
  const changedFiles = (await git(cwd, ['diff','--name-only','-z','--no-renames',base,'--'], signal)).toString().split('\0').filter(Boolean).sort();
  const untrackedNames = (await git(cwd, ['ls-files','--others','--exclude-standard','-z'], signal)).toString().split('\0').filter(Boolean).sort();
  const untracked = untrackedNames.slice(0, BOUNDS.untrackedFiles).map(name => readSmall(cwd, name));
  const hash = createHash('sha256').update(head).update('\0').update(fullDiff).update('\0');
  for (const u of untracked) hash.update(u.path).update('\0').update(u.text ?? u.skipped ?? '').update('\0');
  return {base, head, changedFiles, diff: fullDiff.slice(0, BOUNDS.diff), diffTruncated: fullDiff.length > BOUNDS.diff,
    untracked, untrackedOmitted: Math.max(0, untrackedNames.length - BOUNDS.untrackedFiles),
    empty: !fullDiff && !untrackedNames.length, digest: hash.digest('hex')};
}
