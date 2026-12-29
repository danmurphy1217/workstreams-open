import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  createSteward, createMemoryStewardStore, assertConnector, evidenceFromCheckRun, normalizeFeedback,
  REMOTE_ACTIONS, StewardError,
} from '../steward.mjs';
import { createMockConnector } from '../connector-mock.mjs';

const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40);
const HUMAN = { kind: 'human', id: 'danielmurph8' };
const AGENT = { kind: 'agent', id: 'implementor-1' };
const P = 'proj-1';

function setup({ store = createMemoryStewardStore(), connector = createMockConnector({ now: () => 1 }) } = {}) {
  let t = 1_000;
  let n = 0;
  const steward = createSteward({ store, connector, now: () => ++t, newId: () => 'id-' + (++n) });
  return { steward, store, connector };
}
const pass = (sha, name = 'unit') => ({ sha, kind: 'test', name, command: 'node', args: ['--test'], exitCode: 0, source: 'local-check' });
const failing = (sha, name = 'unit') => ({ sha, kind: 'test', name, command: 'node', args: ['--test'], exitCode: 1, output: 'AssertionError: boom', source: 'local-check' });

test('memory CAS store enforces versions', async () => {
  const s = createMemoryStewardStore();
  assert.equal(await s.get('k'), null);
  assert.equal(await s.cas('k', 0, { a: 1 }), 1);
  await assert.rejects(s.cas('k', 0, { a: 2 }), e => e.code === 'CAS_CONFLICT');
  assert.equal(await s.cas('k', 1, { a: 2 }), 2);
  const row = await s.get('k');
  row.value.a = 99;
  assert.deepEqual((await s.get('k')).value, { a: 2 });
  assert.deepEqual(await s.keys('k'), ['k']);
});

test('steward retries on CAS conflicts and validates store/connector', async () => {
  const inner = createMemoryStewardStore();
  let conflicts = 2;
  const store = { ...inner, async cas(k, v, val) {
    if (conflicts-- > 0) { const e = Error('race'); e.code = 'CAS_CONFLICT'; throw e; }
    return inner.cas(k, v, val);
  } };
  const { steward } = setup({ store });
  await steward.configureProject(P, { requiredChecks: ['unit'] });
  assert.equal((await steward.getStatus(P)).requiredChecks[0], 'unit');
  assert.throws(() => createSteward({ store: {} }), StewardError);
  assert.throws(() => assertConnector({ submitReview() {} }), /postComment/);
});

test('evidence is bound to the exact candidate revision; stale and inconsistent evidence rejected', async () => {
  const { steward } = setup();
  await steward.configureProject(P, { requiredChecks: ['unit', 'build'] });
  assert.deepEqual((await steward.recordEvidence(P, pass(A))).accepted, false);
  await steward.setCandidate(P, { sha: A });
  let r = await steward.recordEvidence(P, pass(A));
  assert.equal(r.accepted, true);
  assert.equal(r.verdict.verdict, 'blocked');
  assert.match(r.verdict.reasons.join(), /awaiting evidence: build/);
  r = await steward.recordEvidence(P, pass(B, 'build'));
  assert.equal(r.accepted, false);
  assert.equal(r.reason, 'stale-revision');
  await assert.rejects(steward.recordEvidence(P, { ...pass(A), status: 'pass', exitCode: 2 }), e => e.code === 'INCONSISTENT');
  await assert.rejects(steward.recordEvidence(P, { sha: 'abc', name: 'x', source: 's', exitCode: 0 }), /full commit sha/);
  r = await steward.recordEvidence(P, evidenceFromCheckRun({ sha: A, name: 'build', command: 'node', args: ['build.mjs'], exitCode: 0, kind: 'build' }));
  assert.equal(r.verdict.verdict, 'approve-recommended');
  const s = await steward.getStatus(P);
  assert.ok(s.log.some(e => e.type === 'evidence-rejected' && e.reason === 'stale-revision'));
});

test('failing evidence -> changes-requested + repair item; passing rerun resolves it', async () => {
  const { steward } = setup();
  await steward.configureProject(P, { requiredChecks: ['unit'] });
  await steward.setCandidate(P, { sha: A });
  const r = await steward.recordEvidence(P, failing(A));
  assert.equal(r.verdict.verdict, 'changes-requested');
  const [item] = await steward.listRepairs(P);
  assert.equal(item.kind, 'fix-test');
  assert.equal(item.sha, A);
  assert.match(item.detail, /boom/);
  // Same failure again does not duplicate the repair.
  await steward.recordEvidence(P, failing(A));
  assert.equal((await steward.listRepairs(P)).length, 1);
  await steward.setCandidate(P, { sha: B });
  assert.equal((await steward.evaluate(P)).verdict, 'blocked');
  const ok = await steward.recordEvidence(P, pass(B));
  assert.equal(ok.verdict.verdict, 'approve-recommended');
  const [resolved] = await steward.listRepairs(P, { status: 'resolved' });
  assert.equal(resolved.resolvedSha, B);
});

test('remote actions are disabled by default and fail closed at every gate', async () => {
  const { steward, connector } = setup();
  await steward.configureProject(P, { requiredChecks: ['unit'] });
  await steward.setCandidate(P, { sha: A });
  await steward.recordEvidence(P, pass(A));
  for (const action of REMOTE_ACTIONS) {
    assert.equal((await steward.submit(P, { action })).reason, 'remote-disabled');
  }
  // Agents cannot enable or approve.
  await assert.rejects(steward.setRemotePolicy(P, { enabled: true, actions: ['approve'], by: AGENT }), e => e.code === 'HUMAN_REQUIRED');
  await assert.rejects(steward.approveAction(P, { action: 'approve', sha: A, by: AGENT }), e => e.code === 'HUMAN_REQUIRED');
  await assert.rejects(steward.setRemotePolicy(P, { enabled: true, by: HUMAN }), /explicit list/);
  await assert.rejects(steward.setRemotePolicy(P, { enabled: 'yes', by: HUMAN }), /true or false/);
  // Approval alone is not enough while disabled.
  await steward.approveAction(P, { action: 'approve', sha: A, by: HUMAN });
  assert.equal((await steward.submit(P, { action: 'approve' })).reason, 'remote-disabled');
  // Enabled for comments only: approve still denied.
  await steward.setRemotePolicy(P, { enabled: true, actions: ['comment'], by: HUMAN });
  assert.equal((await steward.submit(P, { action: 'approve' })).reason, 'action-not-enabled');
  // Enabled but no approval for this action.
  assert.equal((await steward.submit(P, { action: 'comment' })).reason, 'approval-required');
  // Approvals must name the current sha.
  await assert.rejects(steward.approveAction(P, { action: 'comment', sha: B, by: HUMAN }), e => e.code === 'STALE_REVISION');
  // Verdict mismatch: request-changes is not allowed on an approve recommendation.
  await steward.setRemotePolicy(P, { enabled: true, actions: ['request-changes', 'merge'], by: HUMAN });
  await steward.approveAction(P, { action: 'request-changes', sha: A, by: HUMAN });
  assert.equal((await steward.submit(P, { action: 'request-changes' })).reason, 'verdict-approve-recommended');
  // Merge approval invalidated when evidence changes after the human looked.
  await steward.approveAction(P, { action: 'merge', sha: A, by: HUMAN });
  await steward.recordEvidence(P, { ...pass(A, 'lint'), kind: 'lint' });
  assert.equal((await steward.submit(P, { action: 'merge' })).reason, 'approval-required');
  assert.equal(connector.mock.sent().length, 0);
  // Disabling revokes outstanding approvals; anyone may disable.
  await steward.approveAction(P, { action: 'merge', sha: A, by: HUMAN });
  assert.equal((await steward.canSubmit(P, 'merge')).allowed, true);
  await steward.setRemotePolicy(P, { enabled: false, by: AGENT });
  await steward.setRemotePolicy(P, { enabled: true, actions: ['merge'], by: HUMAN });
  assert.equal((await steward.submit(P, { action: 'merge' })).reason, 'approval-required');
  assert.equal(connector.mock.sent().length, 0);
});

test('no connector means nothing can be sent', async () => {
  const { steward } = setup({ connector: null });
  await steward.configureProject(P, {});
  await steward.setCandidate(P, { sha: A });
  await steward.recordEvidence(P, pass(A));
  await steward.setRemotePolicy(P, { enabled: true, actions: ['approve'], by: HUMAN });
  await steward.approveAction(P, { action: 'approve', sha: A, by: HUMAN });
  assert.equal((await steward.submit(P, { action: 'approve' })).reason, 'no-connector');
});

test('approvals are single-use and expire', async () => {
  const { steward, connector } = setup();
  await steward.configureProject(P, {});
  await steward.setCandidate(P, { sha: A });
  await steward.recordEvidence(P, pass(A));
  await steward.setRemotePolicy(P, { enabled: true, actions: ['comment', 'approve'], by: HUMAN });
  await steward.approveAction(P, { action: 'comment', sha: A, by: HUMAN });
  assert.equal((await steward.submit(P, { action: 'comment', body: 'hello' })).sent, true);
  assert.equal((await steward.submit(P, { action: 'comment', body: 'again' })).reason, 'approval-required');
  assert.equal(connector.mock.sent().length, 1);

  let t = 0;
  const s2 = createSteward({ store: createMemoryStewardStore(), connector, now: () => t });
  await s2.configureProject(P, {});
  await s2.setCandidate(P, { sha: A });
  await s2.recordEvidence(P, pass(A));
  await s2.setRemotePolicy(P, { enabled: true, actions: ['approve'], by: HUMAN });
  await s2.approveAction(P, { action: 'approve', sha: A, by: HUMAN, ttlMs: 5000 });
  t = 6000;
  assert.equal((await s2.submit(P, { action: 'approve' })).reason, 'approval-required');
});

test('feedback intake is idempotent across redelivery and restart', async () => {
  const store = createMemoryStewardStore();
  const connector = createMockConnector();
  const { steward } = setup({ store, connector });
  await steward.configureProject(P, { requiredChecks: ['unit'] });
  await steward.setCandidate(P, { sha: A });
  await steward.recordEvidence(P, pass(A));
  connector.mock.reviewComment({ id: 'rc-1', sha: A, body: 'Please handle null input', path: 'core.mjs', line: 10 });
  connector.mock.chatMessage({ id: 'msg-1', text: '@boris the build is flaky on linux' });
  connector.mock.chatMessage({ id: 'msg-2', text: 'nice work', actionable: false });
  connector.mock.ciResult({ id: 'ci-1', sha: A, check: 'ci/linux', status: 'failure', body: 'exit 1' });
  let r = await steward.pollFeedback(P);
  assert.equal(r.results.filter(x => !x.duplicate).length, 4);
  assert.equal(r.verdict.verdict, 'changes-requested');
  const repairs = await steward.listRepairs(P);
  assert.deepEqual(repairs.map(x => x.kind).sort(), ['address-comment', 'address-comment', 'fix-ci']);

  // At-least-once redelivery + direct re-intake: nothing re-applied.
  connector.mock.redeliver();
  r = await steward.pollFeedback(P);
  assert.ok(r.results.every(x => x.duplicate));
  await steward.intakeFeedback(P, [{ source: 'review', id: 'rc-1', sha: A, body: 'Please handle null input' }]);

  // Restart: a fresh steward on the same durable store still dedupes, from a reset cursor too.
  const restarted = createSteward({ store, connector: { ...connector, fetchFeedback: () => connector.fetchFeedback({ cursor: null }) } });
  r = await restarted.pollFeedback(P);
  assert.ok(r.results.every(x => x.duplicate));
  assert.equal((await restarted.listRepairs(P)).length, 3);
  assert.equal((await restarted.getStatus(P)).feedbackCount, 4);
});

test('stale CI feedback is ignored; review comments on old revisions persist', async () => {
  const { steward } = setup();
  await steward.configureProject(P, { requiredChecks: ['unit'] });
  await steward.setCandidate(P, { sha: B });
  await steward.recordEvidence(P, pass(B));
  const { results, verdict } = await steward.intakeFeedback(P, [
    { source: 'ci', id: 'old-ci', sha: A, check: 'ci/linux', status: 'failure' },
    { source: 'review', id: 'old-review', sha: A, state: 'approved', body: 'LGTM' },
  ]);
  assert.equal(results[0].disposition, 'stale-ignored');
  assert.equal(results[1].disposition, 'recorded');
  assert.equal(verdict.verdict, 'approve-recommended');
  assert.throws(() => normalizeFeedback({ source: 'email', id: 'x' }), /source/);
});

test('repairs are resolved only by the current candidate revision', async () => {
  const { steward } = setup();
  await steward.configureProject(P, { requiredChecks: ['unit'] });
  await steward.setCandidate(P, { sha: A });
  await steward.recordEvidence(P, pass(A));
  const { results } = await steward.intakeFeedback(P, [{ source: 'review', id: 'c1', sha: A, state: 'changes_requested', body: 'rename x' }]);
  const repairId = results[0].repairId;
  await assert.rejects(steward.resolveRepair(P, repairId, { sha: B, by: AGENT }), e => e.code === 'STALE_REVISION');
  await steward.setCandidate(P, { sha: B });
  await steward.recordEvidence(P, pass(B));
  assert.equal((await steward.evaluate(P)).verdict, 'changes-requested');
  const resolved = await steward.resolveRepair(P, repairId, { sha: B, by: AGENT, note: 'renamed in B' });
  assert.equal(resolved.resolvedSha, B);
  assert.equal((await steward.evaluate(P)).verdict, 'approve-recommended');
});

test('crash between approval consumption and delivery resumes with the same idempotency key', async () => {
  const store = createMemoryStewardStore();
  const connector = createMockConnector();
  const { steward } = setup({ store, connector });
  await steward.configureProject(P, { requiredChecks: ['unit'] });
  await steward.setCandidate(P, { sha: A });
  await steward.recordEvidence(P, pass(A));
  await steward.setRemotePolicy(P, { enabled: true, actions: ['approve'], by: HUMAN });
  await steward.approveAction(P, { action: 'approve', sha: A, by: HUMAN });
  connector.mock.failNext(1);
  const failed = await steward.submit(P, { action: 'approve' });
  assert.equal(failed.sent, false);
  assert.equal(failed.reason, 'connector-error');
  assert.equal(connector.mock.sent().length, 0);

  // Simulate a crash after prepare: mark the submission as still sending.
  const row = await store.get('steward/project/' + P);
  const sub = Object.values(row.value.submissions)[0];
  sub.status = 'sending';
  await store.cas('steward/project/' + P, row.version, row.value);
  const [resumed] = await createSteward({ store, connector }).resumePending(P);
  assert.equal(resumed.sent, true);
  const again = await connector.submitReview({ idempotencyKey: sub.idempotencyKey });
  assert.equal(again.duplicate, true);
  assert.equal(connector.mock.sent().length, 1);
});

test('end-to-end handshake with the mock connector', async () => {
  const store = createMemoryStewardStore();
  const connector = createMockConnector();
  const { steward } = setup({ store, connector });
  assert.deepEqual(
    { network: (await steward.connectorStatus()).network, credentials: (await steward.connectorStatus()).credentials },
    { network: false, credentials: 'none' });

  // 1. candidate -> evidence -> automatic recommendation
  await steward.configureProject(P, { repo: '/repo', pr: 42, requiredChecks: ['unit', 'build'] });
  await steward.setCandidate(P, { sha: A, ref: 'refs/heads/integration' });
  await steward.recordEvidence(P, pass(A));
  const rec = await steward.recordEvidence(P, { ...pass(A, 'build'), kind: 'build' });
  assert.equal(rec.verdict.verdict, 'approve-recommended');

  // 2. disabled: nothing sent
  assert.equal((await steward.submit(P, { action: 'approve' })).sent, false);
  assert.equal(connector.mock.sent().length, 0);

  // 3. human enables + approves -> mock submit
  await steward.setRemotePolicy(P, { enabled: true, actions: ['approve', 'request-changes', 'comment'], by: HUMAN });
  await steward.approveAction(P, { action: 'approve', sha: A, by: HUMAN, note: 'looks right' });
  const sent = await steward.submit(P, { action: 'approve' });
  assert.equal(sent.sent, true);
  const [out] = connector.mock.sent();
  assert.equal(out.kind, 'submitReview');
  assert.equal(out.request.event, 'APPROVE');
  assert.equal(out.request.sha, A);
  assert.equal(out.request.pr, '42');
  assert.match(out.request.body, /approve-recommended/);
  assert.equal((await steward.getStatus(P)).candidate.state, 'submitted');

  // 4. feedback arrives -> repair items
  connector.mock.reviewComment({ id: 'r1', sha: A, state: 'changes_requested', body: 'Handle empty list', path: 'core.mjs', line: 3 });
  connector.mock.ciResult({ id: 'c1', sha: A, check: 'ci/linux', status: 'failure', body: 'test failed' });
  const polled = await steward.pollFeedback(P);
  assert.equal(polled.verdict.verdict, 'changes-requested');
  const repairs = await steward.listRepairs(P);
  assert.equal(repairs.length, 2);

  // request-changes needs its own approval
  assert.equal((await steward.submit(P, { action: 'request-changes' })).reason, 'approval-required');

  // 5. new revision re-evaluated
  await steward.setCandidate(P, { sha: C });
  assert.equal((await steward.evaluate(P)).verdict, 'changes-requested');
  await steward.recordEvidence(P, pass(C));
  await steward.recordEvidence(P, { ...pass(C, 'build'), kind: 'build' });
  // Old approval cannot be reused for the new revision.
  assert.equal((await steward.submit(P, { action: 'approve' })).reason, 'verdict-changes-requested');
  connector.mock.ciResult({ id: 'c2', sha: C, check: 'ci/linux', status: 'success' });
  await steward.pollFeedback(P);
  const comment = (await steward.listRepairs(P)).find(r => r.kind === 'address-comment');
  await steward.resolveRepair(P, comment.id, { sha: C, by: AGENT });
  const finalVerdict = await steward.evaluate(P);
  assert.equal(finalVerdict.verdict, 'approve-recommended');
  assert.equal(finalVerdict.sha, C);
  assert.equal((await steward.listRepairs(P)).length, 0);
  assert.equal((await steward.submit(P, { action: 'approve' })).reason, 'approval-required');
  await steward.approveAction(P, { action: 'approve', sha: C, by: HUMAN });
  assert.equal((await steward.submit(P, { action: 'approve' })).sent, true);
  const all = connector.mock.sent();
  assert.equal(all.length, 2);
  assert.equal(all[1].request.sha, C);
  const status = await steward.getStatus(P);
  assert.deepEqual(status.history.map(h => h.sha), [A]);
  assert.deepEqual(await steward.listProjects(), [P]);
});

test('modules import only node: builtins (no network modules)', async () => {
  for (const file of ['../steward.mjs', '../connector-mock.mjs']) {
    const src = await readFile(new URL(file, import.meta.url), 'utf8');
    const imports = [...src.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)].map(m => m[1]);
    for (const spec of imports) {
      assert.ok(spec.startsWith('node:'), `${file} imports ${spec}`);
      assert.ok(!['node:http', 'node:https', 'node:net', 'node:dgram', 'node:tls', 'node:child_process'].includes(spec), spec);
    }
    assert.ok(!/\bfetch\s*\(/.test(src.replace(/fetchFeedback/g, '')), `${file} must not call fetch`);
  }
});
