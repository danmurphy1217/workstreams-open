// Post-integration review and PR stewardship (Boris point 9 / track D).
// Dependency-free core: node: builtins only.
//
// The steward is bound to one exact candidate revision (commit sha) per
// project. It collects injected test/build/CI evidence for that sha only
// (evidence for any other sha is rejected as stale), computes a review
// recommendation automatically, ingests feedback (review comments, CI
// results, chat messages) idempotently and turns failures/comments into
// repair work items. Nothing is ever sent to a remote system unless a human
// has (1) enabled remote actions for the project, listing the allowed actions,
// and (2) recorded a per-action approval bound to the exact sha and the exact
// evidence/recommendation the human saw. Everything defaults to disabled and
// every gate fails closed.
//
// All durable state lives in an injected CAS store (see createMemoryStewardStore
// for the contract). Connector side effects happen outside CAS retries and use
// idempotency keys so a crash/retry never double-sends.
import { createHash, randomUUID } from 'node:crypto';

export const VERDICTS = Object.freeze(['approve-recommended', 'changes-requested', 'blocked']);
export const REMOTE_ACTIONS = Object.freeze(['comment', 'request-changes', 'approve', 'merge', 'publish']);
export const EVIDENCE_KINDS = Object.freeze(['test', 'build', 'lint', 'ci']);
export const EVIDENCE_STATUSES = Object.freeze(['pass', 'fail', 'error', 'pending']);
export const FEEDBACK_SOURCES = Object.freeze(['review', 'ci', 'chat']);
export const CANDIDATE_STATES = Object.freeze(['collecting', 'evaluated', 'submitted', 'superseded']);
export const CONNECTOR_METHODS = Object.freeze(['submitReview', 'postComment', 'fetchFeedback', 'status']);

// Allowed candidate state transitions (same-state updates are always allowed).
const TRANSITIONS = {
  collecting: ['evaluated', 'superseded'],
  evaluated: ['collecting', 'submitted', 'superseded'],
  submitted: ['collecting', 'evaluated', 'superseded'],
  superseded: [],
};
// Verdicts each remote action may be taken under.
const ACTION_VERDICTS = {
  comment: ['approve-recommended', 'changes-requested'],
  'request-changes': ['changes-requested'],
  approve: ['approve-recommended'],
  merge: ['approve-recommended'],
  publish: ['approve-recommended'],
};
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const PROJECT_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const NAME = /^[A-Za-z0-9 ._:/@()+-]{1,120}$/;
const MAX_OUTPUT = 4000, MAX_BODY = 8000, MAX_LOG = 500, MAX_HISTORY = 50;
const DEFAULT_APPROVAL_TTL = 24 * 3_600_000;

const copy = value => structuredClone(value);

export class StewardError extends Error {
  constructor(code, message) { super(message); this.name = 'StewardError'; this.code = code; }
}
export class CasConflictError extends Error {
  constructor(key) { super('Version conflict for ' + key + '.'); this.name = 'CasConflictError'; this.code = 'CAS_CONFLICT'; }
}
const fail = (code, message) => { throw new StewardError(code, message); };

const str = (value, label, max, { optional = false } = {}) => {
  if (value == null || value === '') {
    if (optional) return null;
    fail('INVALID', 'Missing ' + label + '.');
  }
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) fail('INVALID', 'Invalid ' + label + '.');
  return value;
};
const sha = (value, label = 'revision') => {
  if (typeof value !== 'string' || !SHA.test(value)) fail('INVALID', 'Invalid ' + label + ': expected a full commit sha.');
  return value;
};
const projectId = value => {
  if (typeof value !== 'string' || !PROJECT_ID.test(value)) fail('INVALID', 'Invalid project id.');
  return value;
};
const tail = (value, max) => (typeof value === 'string' ? (value.length > max ? value.slice(-max) : value) : null);

/** Actors: only { kind: 'human', id } may enable remote actions or approve them. */
function actor(value, { human = false } = {}) {
  if (!value || typeof value !== 'object' || typeof value.id !== 'string' || !value.id.trim() || value.id.length > 200) {
    fail('INVALID_ACTOR', 'An identified actor is required.');
  }
  if (!['human', 'agent', 'system'].includes(value.kind)) fail('INVALID_ACTOR', 'Unknown actor kind.');
  if (human && value.kind !== 'human') fail('HUMAN_REQUIRED', 'Only a human may perform this action.');
  return { kind: value.kind, id: value.id.trim() };
}

// ---------------------------------------------------------------------------
// CAS store contract
// ---------------------------------------------------------------------------

/**
 * CAS store contract (async, all values JSON-compatible):
 *   get(key)                        -> { version: number>=1, value } | null
 *   cas(key, expectedVersion, value) -> new version; expectedVersion 0 means "must not exist".
 *                                      Throws an error with code 'CAS_CONFLICT' on mismatch.
 *   keys(prefix)                     -> sorted string[]
 * Values returned by get must be private copies.
 */
export function assertStewardStore(store) {
  for (const m of ['get', 'cas', 'keys']) {
    if (!store || typeof store[m] !== 'function') fail('INVALID_STORE', 'Steward store must implement ' + m + '().');
  }
  return store;
}

export function createMemoryStewardStore() {
  const data = new Map();
  return {
    async get(key) {
      const row = data.get(key);
      return row ? { version: row.version, value: copy(row.value) } : null;
    },
    async cas(key, expectedVersion, value) {
      const current = data.get(key)?.version ?? 0;
      if (current !== expectedVersion) throw new CasConflictError(key);
      const version = current + 1;
      data.set(key, { version, value: copy(value) });
      return version;
    },
    async keys(prefix = '') { return [...data.keys()].filter(k => k.startsWith(prefix)).sort(); },
  };
}

// ---------------------------------------------------------------------------
// Connector contract
// ---------------------------------------------------------------------------

/**
 * Neutral connector interface. All methods async.
 *   submitReview({ repo, pr, sha, event: 'APPROVE'|'REQUEST_CHANGES'|'COMMENT', body, idempotencyKey }) -> receipt
 *   postComment({ repo, pr, sha, body, idempotencyKey }) -> receipt
 *   fetchFeedback({ projectId, repo, pr, cursor }) -> { items: FeedbackItem[], cursor }
 *   status() -> { name, network: boolean, credentials: string, ... }
 * Optional: merge(req), publish(req) with the same request shape.
 * Connectors must treat a repeated idempotencyKey as the same request.
 */
export function assertConnector(connector) {
  for (const m of CONNECTOR_METHODS) {
    if (!connector || typeof connector[m] !== 'function') fail('INVALID_CONNECTOR', 'Connector must implement ' + m + '().');
  }
  return connector;
}

// ---------------------------------------------------------------------------
// Evidence
// ---------------------------------------------------------------------------

/** Normalizes and validates one evidence record. Throws StewardError on bad input. */
export function normalizeEvidence(input, now = Date.now()) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('INVALID', 'Invalid evidence.');
  const kind = input.kind ?? 'test';
  if (!EVIDENCE_KINDS.includes(kind)) fail('INVALID', 'Unknown evidence kind.');
  const name = str(input.name, 'evidence name', 120);
  if (!NAME.test(name)) fail('INVALID', 'Invalid evidence name.');
  const source = str(input.source, 'evidence source', 120);
  let exitCode = null;
  if (input.exitCode != null) {
    if (!Number.isSafeInteger(input.exitCode)) fail('INVALID', 'Exit code must be an integer.');
    exitCode = input.exitCode;
  }
  let status = input.status ?? null;
  if (status == null) {
    if (exitCode == null) fail('INVALID', 'Evidence needs a status or an exit code.');
    status = exitCode === 0 ? 'pass' : 'fail';
  }
  if (!EVIDENCE_STATUSES.includes(status)) fail('INVALID', 'Unknown evidence status.');
  if (exitCode != null && status !== 'pending' && status !== 'error' && (status === 'pass') !== (exitCode === 0)) {
    fail('INCONSISTENT', 'Evidence status contradicts its exit code.');
  }
  const out = {
    sha: sha(input.sha), kind, name, status, source,
    command: str(input.command, 'command', 200, { optional: true }),
    args: null, exitCode,
    durationMs: Number.isFinite(input.durationMs) && input.durationMs >= 0 ? Math.round(input.durationMs) : null,
    output: tail(input.output, MAX_OUTPUT),
    url: str(input.url, 'url', 2000, { optional: true }),
    observedAt: Number.isFinite(input.observedAt) ? input.observedAt : now,
  };
  if (input.args != null) {
    if (!Array.isArray(input.args) || input.args.length > 40 || input.args.some(a => typeof a !== 'string' || a.length > 500)) {
      fail('INVALID', 'Invalid evidence args.');
    }
    out.args = input.args.slice();
  }
  return out;
}

/** Converts a finished approved-check run into an evidence record. */
export function evidenceFromCheckRun({ sha: rev, name, command, args = [], exitCode, durationMs, output, kind = 'test', source = 'local-check', observedAt }) {
  return { sha: rev, kind, name: name ?? [command, ...args].join(' ').slice(0, 120), command, args, exitCode, durationMs, output, source, observedAt };
}

function evidenceDigest(evidence) {
  const rows = Object.values(evidence)
    .map(e => [e.kind, e.name, e.status, e.exitCode, e.source, e.observedAt])
    .sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

/** Pure recommendation for the current candidate of a project document. */
export function evaluateCandidate(doc, now = Date.now()) {
  const c = doc.candidate;
  if (!c) return null;
  const evidence = Object.values(c.evidence);
  const openRepairs = Object.values(doc.repairs).filter(r => r.status === 'open');
  const failing = evidence.filter(e => e.status === 'fail' || e.status === 'error');
  const pending = evidence.filter(e => e.status === 'pending');
  const missing = doc.requiredChecks.length
    ? doc.requiredChecks.filter(n => !c.evidence[n])
    : (evidence.length ? [] : ['at least one test or CI result']);
  const comments = openRepairs.filter(r => r.kind === 'address-comment');
  const staleChecks = openRepairs.filter(r => r.kind !== 'address-comment' && !c.evidence[r.check]);
  const reasons = [];
  let verdict;
  if (failing.length || comments.length) {
    verdict = 'changes-requested';
    for (const e of failing) reasons.push(`${e.kind} "${e.name}" ${e.status === 'error' ? 'errored' : 'failed'} on ${c.sha.slice(0, 12)}`);
    for (const r of comments) reasons.push(`unresolved ${r.source} feedback: ${r.title}`);
  } else if (missing.length || pending.length) {
    verdict = 'blocked';
    for (const n of missing) reasons.push(`awaiting evidence: ${n}`);
    for (const e of pending) reasons.push(`pending: ${e.name}`);
  } else if (staleChecks.length) {
    verdict = 'changes-requested';
    for (const r of staleChecks) reasons.push(`"${r.check}" failed on an earlier revision and has no result for ${c.sha.slice(0, 12)}`);
  } else {
    verdict = 'approve-recommended';
    reasons.push(`${evidence.length} check(s) passed on ${c.sha.slice(0, 12)}; no open feedback`);
  }
  return {
    sha: c.sha, verdict, reasons, evaluatedAt: now, evidenceDigest: evidenceDigest(c.evidence),
    counts: { evidence: evidence.length, failing: failing.length, pending: pending.length, missing: missing.length, openRepairs: openRepairs.length },
  };
}

/** Default review text built only from recorded evidence and repair items. */
export function renderReviewBody(doc) {
  const c = doc.candidate, v = c?.verdict;
  if (!v) return 'No recommendation.';
  const lines = [`Automated review for ${v.sha}: ${v.verdict}`, ''];
  for (const r of v.reasons) lines.push('- ' + r);
  const ev = Object.values(c.evidence);
  if (ev.length) {
    lines.push('', 'Evidence:');
    for (const e of ev) lines.push(`- [${e.status}] ${e.kind} ${e.name} (${e.source}${e.exitCode != null ? ', exit ' + e.exitCode : ''})`);
  }
  return lines.join('\n').slice(0, MAX_BODY);
}

// ---------------------------------------------------------------------------
// Feedback
// ---------------------------------------------------------------------------

export function normalizeFeedback(input, now = Date.now()) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('INVALID', 'Invalid feedback.');
  if (!FEEDBACK_SOURCES.includes(input.source)) fail('INVALID', 'Unknown feedback source.');
  const id = str(input.id, 'feedback id', 200);
  const out = {
    source: input.source, id,
    idempotencyKey: str(input.idempotencyKey, 'idempotency key', 300, { optional: true }) ?? `${input.source}:${id}`,
    sha: input.sha == null ? null : sha(input.sha),
    author: str(input.author, 'author', 200, { optional: true }),
    body: tail(input.body ?? input.text ?? null, MAX_BODY),
    receivedAt: now,
  };
  if (input.source === 'review') {
    out.state = input.state ?? 'commented';
    if (!['commented', 'changes_requested', 'approved'].includes(out.state)) fail('INVALID', 'Unknown review state.');
    out.path = str(input.path, 'path', 1000, { optional: true });
    out.line = Number.isSafeInteger(input.line) ? input.line : null;
  } else if (input.source === 'ci') {
    out.check = str(input.check, 'check name', 120);
    if (!NAME.test(out.check)) fail('INVALID', 'Invalid check name.');
    const map = { success: 'pass', failure: 'fail', error: 'error', cancelled: 'error', timed_out: 'error', pending: 'pending' };
    if (!map[input.status]) fail('INVALID', 'Unknown CI status.');
    out.status = input.status;
    out.evidenceStatus = map[input.status];
    out.url = str(input.url, 'url', 2000, { optional: true });
  } else {
    out.channel = str(input.channel, 'channel', 200, { optional: true });
    out.actionable = input.actionable !== false;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Steward
// ---------------------------------------------------------------------------

function newDoc(id, now) {
  return {
    schema: 1, projectId: id, repo: null, pr: null, requiredChecks: [], createdAt: now,
    policy: { remoteEnabled: false, actions: [], enabledBy: null, enabledAt: null, history: [] },
    candidate: null, history: [], feedback: {}, cursor: null, repairs: {}, approvals: {}, submissions: {}, log: [],
  };
}

function log(doc, at, type, detail = {}) {
  doc.log.push({ at, type, ...detail });
  if (doc.log.length > MAX_LOG) doc.log.splice(0, doc.log.length - MAX_LOG);
}

function transition(candidate, next) {
  if (candidate.state === next) return;
  if (!TRANSITIONS[candidate.state].includes(next)) fail('BAD_TRANSITION', `Cannot move candidate from ${candidate.state} to ${next}.`);
  candidate.state = next;
}

export function createSteward({ store, connector = null, now = () => Date.now(), newId = randomUUID, maxRetries = 16 } = {}) {
  assertStewardStore(store);
  if (connector) assertConnector(connector);
  const keyOf = id => 'steward/project/' + id;

  async function read(id) {
    const row = await store.get(keyOf(projectId(id)));
    if (!row) fail('UNKNOWN_PROJECT', 'Unknown stewardship project.');
    return row.value;
  }

  // Optimistic read-modify-write. `fn` mutates the doc and returns a result;
  // it must be pure (no side effects) because it may run more than once.
  async function mutate(id, fn, { create = false } = {}) {
    projectId(id);
    for (let i = 0; i < maxRetries; i++) {
      const row = await store.get(keyOf(id));
      if (!row && !create) fail('UNKNOWN_PROJECT', 'Unknown stewardship project.');
      const doc = row ? row.value : newDoc(id, now());
      const result = fn(doc, now());
      try {
        await store.cas(keyOf(id), row ? row.version : 0, doc);
        return result;
      } catch (error) {
        if (error?.code !== 'CAS_CONFLICT') throw error;
      }
    }
    fail('CAS_EXHAUSTED', 'Too many concurrent updates; try again.');
  }

  function reevaluate(doc, at) {
    const c = doc.candidate;
    if (!c) return null;
    c.verdict = evaluateCandidate(doc, at);
    if (c.state !== 'submitted') transition(c, c.verdict.verdict === 'blocked' ? 'collecting' : 'evaluated');
    return c.verdict;
  }

  function openRepair(doc, at, { key, kind, title, detail, sha: rev, source, sourceRef, check = null }) {
    const existing = Object.values(doc.repairs).find(r => r.key === key && r.status === 'open');
    if (existing) {
      existing.sha = rev; existing.detail = detail; existing.updatedAt = at; existing.occurrences += 1;
      return { repair: existing, created: false };
    }
    const repair = {
      id: newId(), key, kind, title: title.slice(0, 200), detail: tail(detail, MAX_OUTPUT), sha: rev, source, sourceRef, check,
      status: 'open', occurrences: 1, createdAt: at, updatedAt: at, resolvedAt: null, resolvedBy: null, resolvedSha: null,
    };
    doc.repairs[repair.id] = repair;
    log(doc, at, 'repair-opened', { repairId: repair.id, kind, key });
    return { repair, created: true };
  }

  // Applies one normalized evidence record to the doc. Never throws for stale input.
  function applyEvidence(doc, at, ev) {
    const c = doc.candidate;
    if (!c) { log(doc, at, 'evidence-rejected', { reason: 'no-candidate', name: ev.name, sha: ev.sha }); return { accepted: false, reason: 'no-candidate' }; }
    if (ev.sha !== c.sha) {
      log(doc, at, 'evidence-rejected', { reason: 'stale-revision', name: ev.name, sha: ev.sha, candidate: c.sha });
      return { accepted: false, reason: 'stale-revision' };
    }
    const previous = c.evidence[ev.name];
    if (previous && previous.observedAt > ev.observedAt) {
      log(doc, at, 'evidence-rejected', { reason: 'older-than-recorded', name: ev.name, sha: ev.sha });
      return { accepted: false, reason: 'older-than-recorded' };
    }
    c.evidence[ev.name] = ev;
    log(doc, at, 'evidence', { name: ev.name, kind: ev.kind, status: ev.status, sha: ev.sha });
    let repair = null;
    const key = 'check:' + ev.name;
    if (ev.status === 'fail' || ev.status === 'error') {
      const kind = ev.kind === 'build' ? 'fix-build' : ev.kind === 'ci' ? 'fix-ci' : ev.kind === 'lint' ? 'fix-lint' : 'fix-test';
      repair = openRepair(doc, at, {
        key, kind, check: ev.name, sha: ev.sha, source: ev.source, sourceRef: ev.url ?? ev.command,
        title: `Fix ${ev.kind} "${ev.name}" on ${ev.sha.slice(0, 12)}`,
        detail: ev.output ?? `${ev.kind} ${ev.name} ${ev.status}${ev.exitCode != null ? ' (exit ' + ev.exitCode + ')' : ''}`,
      }).repair;
    } else if (ev.status === 'pass') {
      for (const r of Object.values(doc.repairs)) {
        if (r.key === key && r.status === 'open') {
          Object.assign(r, { status: 'resolved', resolvedAt: at, resolvedBy: { kind: 'system', id: 'evidence' }, resolvedSha: ev.sha, updatedAt: at });
          log(doc, at, 'repair-resolved', { repairId: r.id, by: 'evidence', sha: ev.sha });
        }
      }
    }
    return { accepted: true, repairId: repair?.id ?? null };
  }

  function applyFeedback(doc, at, fb) {
    if (doc.feedback[fb.idempotencyKey]) {
      doc.feedback[fb.idempotencyKey].deliveries += 1;
      return { key: fb.idempotencyKey, duplicate: true, repairId: doc.feedback[fb.idempotencyKey].repairId };
    }
    const c = doc.candidate;
    const stale = Boolean(fb.sha && (!c || fb.sha !== c.sha));
    const rec = { ...fb, stale, deliveries: 1, disposition: 'recorded', repairId: null };
    if (fb.source === 'ci') {
      if (stale || !fb.sha) rec.disposition = 'stale-ignored';
      else {
        const r = applyEvidence(doc, at, normalizeEvidence({
          sha: fb.sha, kind: 'ci', name: fb.check, status: fb.evidenceStatus, source: 'ci-feedback', url: fb.url, output: fb.body, observedAt: at,
        }, at));
        rec.disposition = r.accepted ? 'evidence' : 'rejected:' + r.reason;
        rec.repairId = r.repairId ?? null;
      }
    } else if ((fb.source === 'review' && fb.state !== 'approved' && fb.body) || (fb.source === 'chat' && fb.actionable && fb.body)) {
      const where = fb.path ? ` (${fb.path}${fb.line ? ':' + fb.line : ''})` : '';
      const first = fb.body.split('\n')[0].slice(0, 120);
      const { repair } = openRepair(doc, at, {
        key: 'feedback:' + fb.idempotencyKey, kind: 'address-comment', sha: fb.sha ?? c?.sha ?? null,
        source: fb.source, sourceRef: fb.idempotencyKey, title: `${fb.author ?? fb.source}${where}: ${first}`, detail: fb.body,
      });
      rec.disposition = 'repair';
      rec.repairId = repair.id;
    }
    doc.feedback[fb.idempotencyKey] = rec;
    log(doc, at, 'feedback', { key: fb.idempotencyKey, source: fb.source, disposition: rec.disposition, stale });
    return { key: fb.idempotencyKey, duplicate: false, disposition: rec.disposition, repairId: rec.repairId };
  }

  function gate(doc, at, action) {
    if (!REMOTE_ACTIONS.includes(action)) return { reason: 'unknown-action' };
    if (!connector) return { reason: 'no-connector' };
    if (['merge', 'publish'].includes(action) && typeof connector[action] !== 'function') return { reason: 'unsupported-by-connector' };
    if (doc.policy.remoteEnabled !== true) return { reason: 'remote-disabled' };
    if (!doc.policy.actions.includes(action)) return { reason: 'action-not-enabled' };
    const c = doc.candidate;
    if (!c || c.state === 'superseded') return { reason: 'no-candidate' };
    const v = c.verdict;
    if (!v || v.sha !== c.sha) return { reason: 'not-evaluated' };
    if (!ACTION_VERDICTS[action].includes(v.verdict)) return { reason: 'verdict-' + v.verdict };
    const approval = Object.values(doc.approvals).find(a =>
      a.action === action && a.sha === c.sha && !a.consumedAt && !a.revokedAt && a.expiresAt > at &&
      a.verdict === v.verdict && a.evidenceDigest === v.evidenceDigest);
    if (!approval) return { reason: 'approval-required' };
    return { approval, candidate: c, verdict: v };
  }

  async function send(doc, sub) {
    const req = { ...sub.request, idempotencyKey: sub.idempotencyKey };
    if (sub.action === 'comment') return connector.postComment(req);
    if (sub.action === 'merge' || sub.action === 'publish') return connector[sub.action](req);
    return connector.submitReview(req);
  }

  async function deliver(id, idempotencyKey) {
    const doc = await read(id);
    const sub = doc.submissions[idempotencyKey];
    let receipt = null, error = null;
    try { receipt = await send(doc, sub); } catch (e) { error = String(e?.message ?? e).slice(0, 500); }
    return mutate(id, (d, at) => {
      const s = d.submissions[idempotencyKey];
      s.attempts += 1;
      if (error) {
        s.status = 'failed'; s.error = error; s.finishedAt = at;
        log(d, at, 'submit-failed', { action: s.action, sha: s.sha, error });
        return { sent: false, reason: 'connector-error', error, idempotencyKey };
      }
      s.status = 'sent'; s.receipt = copy(receipt ?? null); s.finishedAt = at;
      if (d.candidate?.sha === s.sha && d.candidate.state !== 'superseded') transition(d.candidate, 'submitted');
      log(d, at, 'submitted', { action: s.action, sha: s.sha, idempotencyKey });
      return { sent: true, receipt: s.receipt, idempotencyKey };
    });
  }

  return {
    /** Creates or updates a project's stewardship configuration (never its remote policy). */
    async configureProject(id, { repo = null, pr = null, requiredChecks = [] } = {}) {
      const r = str(repo, 'repository', 4096, { optional: true });
      const p = pr == null ? null : str(String(pr), 'pull request', 200);
      if (!Array.isArray(requiredChecks) || requiredChecks.length > 32) fail('INVALID', 'Invalid required checks.');
      for (const n of requiredChecks) if (typeof n !== 'string' || !NAME.test(n)) fail('INVALID', 'Invalid required check name.');
      return mutate(id, (doc, at) => {
        doc.repo = r; doc.pr = p; doc.requiredChecks = [...new Set(requiredChecks)];
        log(doc, at, 'configured', { requiredChecks: doc.requiredChecks });
        reevaluate(doc, at);
        return copy({ projectId: doc.projectId, repo: doc.repo, pr: doc.pr, requiredChecks: doc.requiredChecks });
      }, { create: true });
    },

    /** Binds stewardship to an exact candidate revision; supersedes any previous one. */
    async setCandidate(id, { sha: rev, ref = null, by = { kind: 'system', id: 'integration' } } = {}) {
      sha(rev); const who = actor(by); const r = str(ref, 'ref', 300, { optional: true });
      return mutate(id, (doc, at) => {
        const prev = doc.candidate;
        if (prev && prev.sha === rev) return copy(prev);
        if (prev) {
          transition(prev, 'superseded');
          doc.history.push({ sha: prev.sha, verdict: prev.verdict?.verdict ?? null, supersededAt: at });
          if (doc.history.length > MAX_HISTORY) doc.history.shift();
        }
        doc.candidate = { sha: rev, parent: prev?.sha ?? null, ref: r, setAt: at, setBy: who, state: 'collecting', evidence: {}, verdict: null };
        log(doc, at, 'candidate', { sha: rev, parent: prev?.sha ?? null });
        reevaluate(doc, at);
        return copy(doc.candidate);
      });
    },

    /** Records one test/build/CI result. Evidence for any sha other than the candidate is rejected. */
    async recordEvidence(id, input) {
      const ev = normalizeEvidence(input, now());
      return mutate(id, (doc, at) => {
        const result = applyEvidence(doc, at, ev);
        const verdict = reevaluate(doc, at);
        return copy({ ...result, verdict });
      });
    },

    /** Recomputes and returns the recommendation for the current candidate. */
    async evaluate(id) {
      return mutate(id, (doc, at) => copy(reevaluate(doc, at)));
    },

    /** Idempotent feedback intake. Duplicate idempotency keys are counted, never re-applied. */
    async intakeFeedback(id, items) {
      if (!Array.isArray(items) || items.length > 500) fail('INVALID', 'Feedback must be an array of at most 500 items.');
      const normalized = items.map(i => normalizeFeedback(i, now()));
      return mutate(id, (doc, at) => {
        const results = normalized.map(fb => applyFeedback(doc, at, fb));
        const verdict = reevaluate(doc, at);
        return copy({ results, verdict });
      });
    },

    /** Pulls feedback from the connector and ingests it; the cursor is saved only after intake. */
    async pollFeedback(id) {
      if (!connector) fail('NO_CONNECTOR', 'No connector configured.');
      const doc = await read(id);
      const page = await connector.fetchFeedback({ projectId: id, repo: doc.repo, pr: doc.pr, cursor: doc.cursor });
      const items = Array.isArray(page?.items) ? page.items : [];
      const normalized = [], invalid = [];
      for (const item of items) {
        try { normalized.push(normalizeFeedback(item, now())); } catch (e) { invalid.push(String(e.message)); }
      }
      return mutate(id, (d, at) => {
        const results = normalized.map(fb => applyFeedback(d, at, fb));
        if (invalid.length) log(d, at, 'feedback-invalid', { count: invalid.length });
        if (page?.cursor != null) d.cursor = String(page.cursor).slice(0, 500);
        const verdict = reevaluate(d, at);
        return copy({ results, invalid, verdict, cursor: d.cursor });
      });
    },

    /** Human-only: enable (with an explicit action list) or disable remote actions. Disabling is always allowed. */
    async setRemotePolicy(id, { enabled, actions = [], by } = {}) {
      if (enabled === true) {
        const who = actor(by, { human: true });
        if (!Array.isArray(actions) || !actions.length || actions.some(a => !REMOTE_ACTIONS.includes(a))) {
          fail('INVALID', 'Enabling remote actions requires an explicit list of allowed actions.');
        }
        return mutate(id, (doc, at) => {
          doc.policy = { ...doc.policy, remoteEnabled: true, actions: [...new Set(actions)], enabledBy: who, enabledAt: at };
          doc.policy.history.push({ at, enabled: true, actions: doc.policy.actions, by: who });
          log(doc, at, 'policy', { enabled: true, actions: doc.policy.actions, by: who.id });
          return copy({ remoteEnabled: true, actions: doc.policy.actions, enabledBy: who, enabledAt: at });
        });
      }
      if (enabled !== false) fail('INVALID', 'enabled must be true or false.');
      const who = actor(by);
      return mutate(id, (doc, at) => {
        doc.policy = { ...doc.policy, remoteEnabled: false, actions: [], enabledBy: null, enabledAt: null };
        doc.policy.history.push({ at, enabled: false, by: who });
        for (const a of Object.values(doc.approvals)) if (!a.consumedAt && !a.revokedAt) a.revokedAt = at;
        log(doc, at, 'policy', { enabled: false, by: who.id });
        return { remoteEnabled: false, actions: [] };
      });
    },

    /**
     * Human-only, single-use approval for one remote action on the exact current
     * candidate sha and the exact recommendation/evidence digest it was shown.
     */
    async approveAction(id, { action, sha: rev, by, note = null, ttlMs = DEFAULT_APPROVAL_TTL } = {}) {
      const who = actor(by, { human: true });
      if (!REMOTE_ACTIONS.includes(action)) fail('INVALID', 'Unknown remote action.');
      sha(rev);
      const n = str(note, 'note', 2000, { optional: true });
      if (!Number.isSafeInteger(ttlMs) || ttlMs < 1000 || ttlMs > 7 * 24 * 3_600_000) fail('INVALID', 'Invalid approval lifetime.');
      return mutate(id, (doc, at) => {
        const c = doc.candidate;
        if (!c || c.sha !== rev) fail('STALE_REVISION', 'Approval must name the current candidate revision.');
        if (!c.verdict) fail('NOT_EVALUATED', 'Candidate has no recommendation yet.');
        const approval = {
          id: newId(), action, sha: rev, verdict: c.verdict.verdict, evidenceDigest: c.verdict.evidenceDigest,
          by: who, note: n, at, expiresAt: at + ttlMs, consumedAt: null, revokedAt: null,
        };
        doc.approvals[approval.id] = approval;
        log(doc, at, 'approval', { approvalId: approval.id, action, sha: rev, by: who.id });
        return copy(approval);
      });
    },

    /** Returns the gate decision for an action without changing anything. */
    async canSubmit(id, action) {
      const doc = await read(id);
      const g = gate(doc, now(), action);
      return g.reason ? { allowed: false, reason: g.reason } : { allowed: true, approvalId: g.approval.id };
    },

    /**
     * Attempts one remote action. Fails closed (nothing sent) unless every gate
     * passes; the matching approval is consumed before the connector is called.
     */
    async submit(id, { action, body = null } = {}) {
      const b = str(body, 'body', MAX_BODY, { optional: true });
      const prepared = await mutate(id, (doc, at) => {
        const g = gate(doc, at, action);
        if (g.reason) {
          log(doc, at, 'submit-denied', { action, reason: g.reason, sha: doc.candidate?.sha ?? null });
          return { sent: false, reason: g.reason };
        }
        g.approval.consumedAt = at;
        const idempotencyKey = `${doc.projectId}:${g.candidate.sha}:${action}:${g.approval.id}`;
        const event = action === 'approve' ? 'APPROVE' : action === 'request-changes' ? 'REQUEST_CHANGES' : null;
        doc.submissions[idempotencyKey] = {
          idempotencyKey, action, sha: g.candidate.sha, approvalId: g.approval.id, verdict: g.verdict.verdict,
          status: 'sending', attempts: 0, createdAt: at, finishedAt: null, receipt: null, error: null,
          request: { repo: doc.repo, pr: doc.pr, sha: g.candidate.sha, ...(event ? { event } : {}), body: b ?? renderReviewBody(doc) },
        };
        log(doc, at, 'submit-prepared', { action, sha: g.candidate.sha, idempotencyKey });
        return { idempotencyKey };
      });
      if (!prepared.idempotencyKey) return prepared;
      return deliver(id, prepared.idempotencyKey);
    },

    /** After a crash, re-sends submissions left in 'sending' with their original idempotency keys. */
    async resumePending(id) {
      const doc = await read(id);
      const out = [];
      for (const s of Object.values(doc.submissions)) if (s.status === 'sending') out.push(await deliver(id, s.idempotencyKey));
      return out;
    },

    /** Marks a repair item resolved by a fix in the exact current candidate revision. */
    async resolveRepair(id, repairId, { sha: rev, by, note = null } = {}) {
      const who = actor(by); sha(rev);
      const n = str(note, 'note', 2000, { optional: true });
      return mutate(id, (doc, at) => {
        const r = doc.repairs[repairId];
        if (!r) fail('UNKNOWN_REPAIR', 'Unknown repair item.');
        if (!doc.candidate || doc.candidate.sha !== rev) fail('STALE_REVISION', 'A repair is resolved only by the current candidate revision.');
        if (r.status !== 'open') return copy(r);
        Object.assign(r, { status: 'resolved', resolvedAt: at, resolvedBy: who, resolvedSha: rev, note: n, updatedAt: at });
        log(doc, at, 'repair-resolved', { repairId, by: who.id, sha: rev });
        reevaluate(doc, at);
        return copy(r);
      });
    },

    /** Repair work items (default: open), oldest first, ready to hand to an implementor. */
    async listRepairs(id, { status = 'open' } = {}) {
      const doc = await read(id);
      return Object.values(doc.repairs).filter(r => status === 'all' || r.status === status)
        .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1)).map(copy);
    },

    /** Read-only snapshot for the lead/review view. */
    async getStatus(id) {
      const doc = await read(id);
      const open = Object.values(doc.repairs).filter(r => r.status === 'open').length;
      return copy({
        projectId: doc.projectId, repo: doc.repo, pr: doc.pr, requiredChecks: doc.requiredChecks,
        policy: { remoteEnabled: doc.policy.remoteEnabled, actions: doc.policy.actions, enabledBy: doc.policy.enabledBy, enabledAt: doc.policy.enabledAt },
        candidate: doc.candidate, history: doc.history, openRepairs: open,
        feedbackCount: Object.keys(doc.feedback).length, cursor: doc.cursor,
        submissions: Object.values(doc.submissions).map(({ request, ...s }) => s),
        approvals: Object.values(doc.approvals), log: doc.log.slice(-50),
      });
    },

    async connectorStatus() { return connector ? connector.status() : null; },
    async listProjects() { return (await store.keys('steward/project/')).map(k => k.slice('steward/project/'.length)); },
  };
}
