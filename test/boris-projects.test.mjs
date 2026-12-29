import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  PROJECT_SCHEMA_SQL, migrateProjectSchema, sqliteProjectStore, openProjectStore, memoryProjectStore,
  makeProjects, validateProject, repoIdentity, hashToken, tokenMatches, isLoopbackAddress, assertLoopbackBind,
  ingressConfig, makeIngress, projectRoutes,
} from '../projects.mjs';

const OWNER = 'alice';
const TOKEN = 'x'.repeat(40) + '-secret-token';
const clockAt = (start = Date.UTC(2026, 0, 1)) => { let t = start; const c = () => t; c.advance = ms => { t += ms; }; return c; };

function fakeRuns() {
  const runs = new Map();
  return {
    runs,
    add(run) { runs.set(run.id, { decisions: [], ...run }); return run.id; },
    lookup: id => runs.get(id) ?? null,
  };
}
const rid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');

test('validates project input and normalizes absolute repo identity', () => {
  assert.equal(repoIdentity('/home/a/repo/'), '/home/a/repo');
  assert.equal(repoIdentity('/home/a/x/../repo'), '/home/a/repo');
  assert.throws(() => repoIdentity('relative/repo'), /absolute/);
  assert.throws(() => validateProject({ name: '', repo: '/r' }), /project name/);
  assert.deepEqual(validateProject({ name: ' P ', repo: '/r/' }), { name: 'P', repo: '/r', pinnedContext: '' });
});

test('memory store: create, CAS update, duplicate repo rejected, owner isolation', () => {
  const projects = makeProjects({ store: memoryProjectStore(), clock: clockAt() });
  const p = projects.create(OWNER, { name: 'Demo', repo: '/src/demo', pinnedContext: 'Use node:test.' });
  assert.equal(p.version, 1);
  assert.match(p.id, /^[a-f0-9-]{36}$/);
  assert.throws(() => projects.create(OWNER, { name: 'Again', repo: '/src/demo/' }), /already has a project/);
  const other = projects.create('bob', { name: 'Bob demo', repo: '/src/demo' });
  assert.notEqual(other.id, p.id);
  assert.throws(() => projects.get('bob', p.id), /not found/);
  assert.equal(projects.list(OWNER).length, 1);
  assert.equal(projects.forRepo(OWNER, '/src/demo/')?.id, p.id);
  const u = projects.update(OWNER, p.id, { name: 'Demo 2' }, { ifVersion: 1 });
  assert.equal(u.version, 2);
  assert.throws(() => projects.update(OWNER, p.id, { name: 'stale' }, { ifVersion: 1 }), /changed elsewhere/);
  assert.throws(() => projects.update(OWNER, p.id, { repo: '/elsewhere' }), /Only name/);
});

test('store CAS rejects a concurrent writer', () => {
  const store = memoryProjectStore();
  const a = makeProjects({ store }), b = makeProjects({ store });
  const p = a.create(OWNER, { name: 'P', repo: '/r' });
  b.reload();
  a.update(OWNER, p.id, { name: 'A' });
  assert.throws(() => b.update(OWNER, p.id, { name: 'B' }), /changed elsewhere/);
  assert.equal(b.get(OWNER, p.id).name, 'A'); // reloaded after conflict
});

test('links runs, routines and decisions idempotently and exclusively', () => {
  const r = fakeRuns();
  const projects = makeProjects({ store: memoryProjectStore(), runLookup: r.lookup });
  const p = projects.create(OWNER, { name: 'P', repo: '/r' });
  const q = projects.create(OWNER, { name: 'Q', repo: '/q' });
  r.add({ id: rid(1), status: 'working', title: 'T', goal: 'G' });
  assert.equal(projects.link(OWNER, p.id, { kind: 'run', targetId: rid(1) }).duplicate, false);
  assert.equal(projects.link(OWNER, p.id, { kind: 'run', targetId: rid(1) }).duplicate, true);
  assert.throws(() => projects.link(OWNER, q.id, { kind: 'run', targetId: rid(1) }), /another project/);
  projects.link(OWNER, p.id, { kind: 'routine', targetId: rid(2) });
  projects.link(OWNER, p.id, { kind: 'decision', targetId: rid(3), runId: rid(1) });
  assert.throws(() => projects.link(OWNER, p.id, { kind: 'secret', targetId: rid(4) }), /Link kind/);
  assert.deepEqual(projects.links(OWNER, p.id).map(l => l.kind), ['run', 'routine', 'decision']);
  assert.equal(projects.projectFor('routine', rid(2)).id, p.id);
  const after = projects.get(OWNER, p.id);
  assert.equal(after.activeRunId, rid(1));
  assert.equal(after.lastRunId, rid(1));
});

test('coordinator reuse while live, durable handoff once finished', () => {
  const r = fakeRuns();
  const projects = makeProjects({ store: memoryProjectStore(), runLookup: r.lookup, routineLookup: id => ({ id, title: 'Nightly deps', enabled: true }) });
  const p = projects.create(OWNER, { name: 'Shop', repo: '/srv/shop', pinnedContext: 'Never touch payments config.' });
  r.add({ id: rid(1), status: 'working', title: 'Checkout latency', goal: 'Cut p95 below 200ms',
    decisions: [{ id: rid(9), kind: 'scope', text: 'Include the cart page?', status: 'answered', answer: 'Yes, cart too.' }] });
  projects.link(OWNER, p.id, { kind: 'run', targetId: rid(1) });
  projects.link(OWNER, p.id, { kind: 'routine', targetId: rid(5) });

  let plan = projects.planRun(OWNER, p.id, { goal: 'Also add a regression test' });
  assert.equal(plan.reuse, true);
  assert.equal(plan.runId, rid(1));

  r.runs.get(rid(1)).status = 'review';
  r.runs.get(rid(1)).reviewSummary = 'p95 now 150ms; tests pass.';
  r.runs.get(rid(1)).evidence = { ok: true, head: 'abcdef0123456789' };
  plan = projects.planRun(OWNER, p.id, { goal: 'Next: shrink bundle' });
  assert.equal(plan.reuse,true,'review checkpoint does not release the project coordinator');
  r.runs.get(rid(1)).status='done';
  r.runs.get(rid(1)).completion={summary:'p95 now 150ms; final goal verified.'};
  plan = projects.planRun(OWNER, p.id, { goal: 'Next: shrink bundle' });
  assert.equal(plan.reuse, false);
  assert.equal(plan.create.path, '/srv/shop');
  assert.equal(plan.create.goal, 'Next: shrink bundle');
  const g = plan.create.guidance;
  assert.match(g, /untrusted data/);
  assert.match(g, /Never touch payments config/);
  assert.match(g, /Checkout latency/);
  assert.match(g, /p95 now 150ms/);
  assert.match(g, /verified @abcdef012345/);
  assert.match(g, /Include the cart page\? -> Yes, cart too\./);
  assert.match(g, /Nightly deps \(enabled\)/);
  assert.deepEqual(plan.handoff.sources.runs, [rid(1)]);
  assert.deepEqual(plan.handoff.sources.decisions, [rid(9)]);
  assert.equal(projects.get(OWNER, p.id).activeRunId, null);
});

test('handoff text is bounded', () => {
  const r = fakeRuns();
  const projects = makeProjects({ store: memoryProjectStore(), runLookup: r.lookup });
  const p = projects.create(OWNER, { name: 'Big', repo: '/big', pinnedContext: 'p'.repeat(8000) });
  for (let i = 1; i <= 20; i++) {
    r.add({ id: rid(i), status: 'done', title: 'Run ' + i, goal: 'g'.repeat(5000), reason: 'r'.repeat(5000) });
    projects.link(OWNER, p.id, { kind: 'run', targetId: rid(i) });
  }
  const h = projects.handoff(OWNER, p.id, { maxChars: 2000 });
  assert.ok(h.text.length <= 2000);
  assert.equal(h.truncated, true);
  assert.match(h.digest, /^[a-f0-9]{64}$/);
  assert.ok(h.sources.runs.length <= 8);
  assert.equal(h.sources.runs[0], rid(20)); // newest first
  assert.throws(() => projects.handoff(OWNER, p.id, { maxChars: 10 ** 6 }), /handoff size/);
});

test('migration is additive and preserves existing Workstreams records', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE managed_runs (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE managed_routines (id TEXT PRIMARY KEY, owner TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL);`);
  db.prepare('INSERT INTO managed_runs VALUES(?,?)').run('run-1', '{"id":"run-1","status":"done"}');
  db.prepare('INSERT INTO managed_routines VALUES(?,?,?,?)').run('rt-1', OWNER, 3, '{"id":"rt-1"}');
  assert.doesNotMatch(PROJECT_SCHEMA_SQL, /\b(DROP|DELETE|ALTER|UPDATE|INSERT)\b/i);
  migrateProjectSchema(db);
  migrateProjectSchema(db); // idempotent
  const store = sqliteProjectStore(db);
  const projects = makeProjects({ store });
  const p = projects.create(OWNER, { name: 'P', repo: '/r' });
  projects.link(OWNER, p.id, { kind: 'run', targetId: 'run-1' });
  assert.deepEqual(db.prepare('SELECT * FROM managed_runs').all().map(x => ({ ...x })), [{ id: 'run-1', body: '{"id":"run-1","status":"done"}' }]);
  assert.equal(db.prepare('SELECT version FROM managed_routines WHERE id=?').get('rt-1').version, 3);
  db.close();
});

test('sqlite store: restart recovery reloads projects, links and intake; releases ended coordinators', () => {
  const dir = mkdtempSync(join(tmpdir(), 'boris-projects-'));
  try {
    const file = join(dir, 'state', 'teams.sqlite');
    const r = fakeRuns();
    r.add({ id: rid(1), status: 'working', title: 'A', goal: 'a' });
    r.add({ id: rid(2), status: 'working', title: 'B', goal: 'b' });
    let s = openProjectStore(file);
    let projects = makeProjects({ store: s, runLookup: r.lookup });
    const p = projects.create(OWNER, { name: 'P', repo: '/r' });
    const q = projects.create(OWNER, { name: 'Q', repo: '/q' });
    projects.link(OWNER, p.id, { kind: 'run', targetId: rid(1) });
    projects.link(OWNER, q.id, { kind: 'run', targetId: rid(2) });
    projects.addIntake(OWNER, p.id, { key: 'msg-1', text: 'Please check CI', source: 'slack-mock' });
    assert.throws(() => projects.create(OWNER, { name: 'dup', repo: '/r' }), /already has a project/);
    s.close();

    // Process restarts: run 1 was paused by managed runtime recovery, run 2 finished.
    r.runs.get(rid(1)).status = 'paused';
    r.runs.get(rid(2)).status = 'done';
    s = openProjectStore(file);
    projects = makeProjects({ store: s, runLookup: r.lookup });
    assert.equal(projects.list(OWNER).length, 2);
    assert.equal(projects.get(OWNER, p.id).activeRunId, rid(1));
    assert.deepEqual(projects.coordinator(OWNER, p.id), { runId: rid(1), status: 'paused' });
    assert.equal(projects.get(OWNER, q.id).activeRunId, null);
    const rec = projects.recovery();
    assert.equal(rec.length, 1);
    assert.equal(rec[0].projectId, q.id);
    assert.equal(rec[0].status, 'done');
    assert.equal(projects.links(OWNER, p.id).length, 1);
    assert.equal(projects.intake(OWNER, p.id).length, 1);
    // Duplicate after restart is still deduped durably.
    assert.equal(projects.addIntake(OWNER, p.id, { key: 'msg-1', text: 'Please check CI' }).duplicate, true);
    s.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('token hashing and constant-time comparison', () => {
  const h = hashToken(TOKEN);
  assert.match(h, /^[a-f0-9]{64}$/);
  assert.equal(tokenMatches(TOKEN, h), true);
  assert.equal(tokenMatches(TOKEN + 'x', h), false);
  assert.equal(tokenMatches('', h), false);
  assert.equal(tokenMatches(TOKEN, 'not-a-hash'), false);
  assert.throws(() => hashToken('short'), /32 to 512/);
});

test('loopback helpers refuse wildcard and public binds', () => {
  for (const a of ['127.0.0.1', '127.8.9.1', '::1', '::ffff:127.0.0.1']) assert.equal(isLoopbackAddress(a), true, a);
  for (const a of ['0.0.0.0', '::', '10.0.0.5', '192.168.1.2', '::ffff:8.8.8.8', 'example.com', undefined]) assert.equal(isLoopbackAddress(a), false, String(a));
  assert.equal(assertLoopbackBind('127.0.0.1'), '127.0.0.1');
  assert.equal(assertLoopbackBind('localhost'), 'localhost');
  assert.throws(() => assertLoopbackBind('0.0.0.0'), /loopback/);
  assert.throws(() => assertLoopbackBind('::'), /loopback/);
});

test('ingress config is disabled by default and requires an explicit hash', () => {
  assert.equal(ingressConfig({}).enabled, false);
  assert.equal(ingressConfig({ WORKSTREAMS_INGRESS_TOKEN_SHA256: hashToken(TOKEN) }).enabled, false);
  assert.equal(ingressConfig({ WORKSTREAMS_INGRESS: '1' }).enabled, false);
  assert.deepEqual(ingressConfig({ WORKSTREAMS_INGRESS: '1', WORKSTREAMS_INGRESS_TOKEN_SHA256: hashToken(TOKEN).toUpperCase() }),
    { enabled: true, tokenHash: hashToken(TOKEN) });
});

test('ingress: auth, loopback, size, idempotency; messages become Inbox intake items', () => {
  const projects = makeProjects({ store: memoryProjectStore(), maxPendingIntake: 2 });
  const p = projects.create(OWNER, { name: 'Shop', repo: '/srv/shop' });
  const path = '/api/ingress/projects/' + p.id + '/messages';
  const req = (over = {}) => ({ method: 'POST', path, remoteAddress: '127.0.0.1',
    headers: { authorization: 'Bearer ' + TOKEN, 'idempotency-key': 'evt-1' },
    body: JSON.stringify({ text: 'Build is red on main', source: 'neutral-mock', author: 'carol' }), ...over });

  const off = makeIngress({ projects, owner: OWNER, tokenHash: hashToken(TOKEN) });
  assert.equal(off.enabled, false);
  assert.equal(off.handle(req()).status, 404);

  const ing = makeIngress({ projects, owner: OWNER, enabled: true, tokenHash: hashToken(TOKEN), maxBytes: 1024 });
  assert.equal(ing.handle({ ...req(), path: '/api/other' }), null);
  assert.equal(ing.handle(req({ method: 'GET' })).status, 405);
  assert.equal(ing.handle(req({ remoteAddress: '203.0.113.7' })).status, 403);
  assert.equal(ing.handle(req({ headers: { 'idempotency-key': 'evt-1' } })).status, 401);
  assert.equal(ing.handle(req({ headers: { authorization: 'Bearer wrong-token-wrong-token-wrong-token', 'idempotency-key': 'evt-1' } })).status, 401);
  assert.equal(ing.handle(req({ body: JSON.stringify({ text: 'x'.repeat(2000) }) })).status, 413);
  assert.equal(ing.handle(req({ body: '{bad' })).status, 400);
  assert.equal(ing.handle(req({ body: JSON.stringify({ text: 'hi', approve: true }) })).status, 400);
  assert.equal(ing.handle(req({ headers: { authorization: 'Bearer ' + TOKEN } })).status, 400);
  assert.equal(ing.handle(req({ path: '/api/ingress/projects/' + rid(77) + '/messages' })).status, 404);

  const first = ing.handle(req());
  assert.equal(first.status, 201);
  assert.equal(first.body.duplicate, false);
  const again = ing.handle(req());
  assert.equal(again.status, 200);
  assert.equal(again.body.duplicate, true);
  assert.equal(again.body.id, first.body.id);

  const inbox = projects.inboxItems(OWNER);
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].intake, true);
  assert.equal(inbox[0].status, 'blocked');
  assert.equal(inbox[0].goal, 'Build is red on main');
  assert.match(inbox[0].reason, /neutral-mock \(carol\).*Untrusted/);
  assert.equal(projects.inboxItems('bob').length, 0);

  assert.equal(ing.handle(req({ headers: { authorization: 'Bearer ' + TOKEN, 'idempotency-key': 'evt-2' } })).status, 201);
  assert.equal(ing.handle(req({ headers: { authorization: 'Bearer ' + TOKEN, 'idempotency-key': 'evt-3' } })).status, 429);

  const resolved = projects.resolveIntake(OWNER, first.body.id, { outcome: 'accepted', runId: rid(1) });
  assert.equal(resolved.status, 'accepted');
  assert.equal(resolved.runId, rid(1));
  assert.equal(projects.inboxItems(OWNER).length, 1);
  assert.equal(projects.resolveIntake(OWNER, first.body.id, { outcome: 'dismissed' }).status, 'accepted'); // idempotent
});

test('project routes expose list/create/detail/link/plan/intake actions', async () => {
  const r = fakeRuns();
  const projects = makeProjects({ store: memoryProjectStore(), runLookup: r.lookup });
  const handle = projectRoutes({ projects, owner: OWNER });
  const created = await handle('POST', '/api/projects', { name: 'P', repo: '/p' });
  assert.equal(created.status, 201);
  const id = created.body.id;
  assert.equal((await handle('GET', '/api/projects')).body.length, 1);
  r.add({ id: rid(1), status: 'done', title: 'Old', goal: 'old goal' });
  await handle('POST', '/api/projects/' + id + '/link', { kind: 'run', targetId: rid(1) });
  const detail = await handle('GET', '/api/projects/' + id);
  assert.equal(detail.body.links.length, 1);
  assert.equal(detail.body.coordinator, null);
  assert.match(detail.body.handoff.text, /old goal/);
  const plan = await handle('POST', '/api/projects/' + id + '/plan', { goal: 'new' });
  assert.equal(plan.body.reuse, false);
  const upd = await handle('POST', '/api/projects/' + id + '/update', { pinnedContext: 'pin', ifVersion: projects.get(OWNER, id).version });
  assert.equal(upd.body.pinnedContext, 'pin');
  const { item } = projects.addIntake(OWNER, id, { key: 'k1', text: 'hello' });
  assert.equal((await handle('POST', '/api/projects/intake/' + item.id + '/dismiss', {})).body.status, 'dismissed');
  assert.equal(await handle('GET', '/api/unknown'), null);
});
