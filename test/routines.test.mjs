// Dependency-free routines core tests: node:test, injectable clock, no network/provider.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import {
  makeRoutines, managedRunStatus, managedStarter, memoryRoutineStore, nextRunAfter, routineRoutes,
  validateRoutine, validateSchedule,
} from '../routines.mjs';
import { managedInboxEntries } from '../public/workflow.js';

const MIN = 60_000;
const T0 = Date.UTC(2026, 0, 5, 12, 0, 0);
const OWNER = 'owner-1';
const input = (extra = {}) => ({
  title: 'Nightly check', repo: '/tmp/repo', goal: 'Run the checks', limits: { maxTurns: 10 },
  checks: [{ command: 'node', args: ['--test'] }], schedule: { kind: 'interval', everyMinutes: 60 }, ...extra,
});

/** Fake managed layer: records every start; runs stay in the status we set. */
function harness({ store = memoryRoutineStore(), clockRef = { now: T0 }, startImpl, recoverClaim, prefix = 'run-' } = {}) {
  const runs = new Map(), starts = [];
  const start = startImpl ?? (async (routine, meta) => {
    const id = prefix + (starts.length + 1);
    starts.push({ routine, meta, id });
    runs.set(id, { status: 'planning', reason: '' });
    return { id };
  });
  const routines = makeRoutines({ store, start, runStatus: id => runs.get(id) ?? null, recoverClaim, clock: () => clockRef.now });
  return { routines, runs, starts, store, clockRef };
}

test('schedule validation and next-run math', () => {
  assert.throws(() => validateSchedule({ kind: 'interval', everyMinutes: 5 }), /15 to 10080/);
  assert.throws(() => validateSchedule({ kind: 'daily', at: '25:00' }), /HH:MM/);
  assert.throws(() => validateSchedule({ kind: 'cron' }), /interval or daily/);
  assert.equal(nextRunAfter({ kind: 'interval', everyMinutes: 30 }, T0), T0 + 30 * MIN);
  const daily = validateSchedule({ kind: 'daily', at: '09:30' });
  assert.equal(nextRunAfter(daily, T0), Date.UTC(2026, 0, 6, 9, 30));
  assert.equal(nextRunAfter(daily, Date.UTC(2026, 0, 6, 9, 0)), Date.UTC(2026, 0, 6, 9, 30));
  // Exactly at the time → strictly after, so next day.
  assert.equal(nextRunAfter(daily, Date.UTC(2026, 0, 6, 9, 30)), Date.UTC(2026, 0, 7, 9, 30));
  // UTC+2: 09:30 local is 07:30Z.
  assert.equal(nextRunAfter({ kind: 'daily', at: '09:30', utcOffsetMinutes: 120 }, T0), Date.UTC(2026, 0, 6, 7, 30));
  assert.throws(() => validateRoutine(input({ repo: 'relative' })), /absolute/);
  assert.throws(() => validateRoutine(input({ checks: [] })), /one to eight/);
  assert.equal(validateRoutine(input()).includedOnlyConfirmed, false);
  assert.equal(validateRoutine(input({ includedOnlyConfirmed: 'yes' })).includedOnlyConfirmed, false);
});

test('created routines start paused; enable/pause are durable across restart', async () => {
  const h = harness();
  const r = h.routines.create(OWNER, input());
  assert.equal(r.enabled, false);
  assert.equal(r.nextRunAt, null);
  h.clockRef.now += 10 * 60 * MIN;
  assert.deepEqual(await h.routines.tick(), []);
  assert.equal(h.starts.length, 0);

  const enabled = h.routines.enable(OWNER, r.id);
  assert.equal(enabled.nextRunAt, h.clockRef.now + 60 * MIN);
  const again = harness({ store: h.store, clockRef: h.clockRef }).routines;
  assert.equal(again.get(OWNER, r.id).enabled, true);
  assert.equal(again.get(OWNER, r.id).nextRunAt, enabled.nextRunAt);

  again.pause(OWNER, r.id);
  const third = harness({ store: h.store, clockRef: h.clockRef }).routines;
  assert.equal(third.get(OWNER, r.id).enabled, false);
  assert.equal(third.get(OWNER, r.id).nextRunAt, null);
  assert.throws(() => third.get('someone-else', r.id), /not found/);
  assert.throws(() => third.enable('someone-else', r.id), /not found/);
});

test('fires when due, records next/last result, never overlaps a live run', async () => {
  const h = harness();
  const { id } = h.routines.create(OWNER, input());
  h.routines.enable(OWNER, id);
  assert.deepEqual(await h.routines.tick(), [], 'not due yet');

  h.clockRef.now += 60 * MIN;
  const [fired] = await h.routines.tick();
  assert.equal(h.starts.length, 1);
  assert.equal(h.starts[0].routine.id, id);
  assert.match(h.starts[0].meta.claimId, /^[a-f0-9-]{36}$/);
  assert.equal(fired.activeRunId, 'run-1');
  assert.equal(fired.lastRunId, 'run-1');
  assert.equal(fired.lastResult.status, 'started');
  assert.equal(fired.claim, null);
  assert.equal(fired.nextRunAt, h.clockRef.now + 60 * MIN);

  // Next slot arrives while run-1 is still working: no second run.
  h.clockRef.now += 3 * 60 * MIN;
  await h.routines.tick();
  assert.equal(h.starts.length, 1);

  // Run finishes; the tick records the result and, being overdue, fires once.
  h.runs.set('run-1', { status: 'done', reason: '' });
  const [second] = await h.routines.tick();
  assert.equal(h.starts.length, 2);
  assert.equal(second.activeRunId, 'run-2');
  h.runs.set('run-2', { status: 'review', reason: '' });
  await h.routines.tick();
  assert.equal(h.routines.get(OWNER,id).activeRunId,'run-2','checkpoint review keeps routine active');
  h.runs.set('run-2',{status:'done',reason:''});
  await h.routines.tick();
  const after = h.routines.get(OWNER, id);
  assert.equal(after.activeRunId, null);
  assert.deepEqual({ ...after.lastResult, at: undefined }, { status: 'done', reason: '', runId: 'run-2', at: undefined });
  assert.equal(after.blocker, null);
});

test('missed ticks coalesce into a single run and are not replayed', async () => {
  const h = harness();
  const { id } = h.routines.create(OWNER, input({ schedule: { kind: 'interval', everyMinutes: 15 } }));
  h.routines.enable(OWNER, id);
  h.clockRef.now += 24 * 60 * MIN; // 96 missed slots (e.g. laptop asleep)
  await h.routines.tick();
  await h.routines.tick();
  assert.equal(h.starts.length, 1);
  const r = h.routines.get(OWNER, id);
  assert.ok(r.nextRunAt > h.clockRef.now);
  h.runs.set('run-1', { status: 'done' });
  await h.routines.tick();
  assert.equal(h.starts.length, 1, 'still waiting for the next future slot');
});

test('concurrent ticks and a second scheduler on the same store start at most once', async () => {
  const store = memoryRoutineStore(), clockRef = { now: T0 };
  let release;
  const gate = new Promise(r => { release = r; });
  const starts = [];
  const startImpl = async routine => { starts.push(routine.id); await gate; return { id: 'run-x' }; };
  const a = harness({ store, clockRef, startImpl });
  const { id } = a.routines.create(OWNER, input());
  a.routines.enable(OWNER, id);
  const b = harness({ store, clockRef, startImpl }); // another process sharing the durable store
  clockRef.now += 61 * MIN;
  const p1 = a.routines.tick(), p2 = a.routines.tick(), p3 = b.routines.tick();
  await new Promise(r => setImmediate(r));
  assert.equal(starts.length, 1);
  assert.throws(() => a.routines.enable(OWNER, id), /starting a run/);
  assert.throws(() => a.routines.remove(OWNER, id), /finish first/);
  release();
  await Promise.all([p1, p2, p3]);
  assert.equal(starts.length, 1);
  assert.ok(store.loadRoutines()[0].claim === null);
});

test('restart with an unfinished claim blocks instead of double-starting', async () => {
  const store = memoryRoutineStore(), clockRef = { now: T0 };
  const a = harness({ store, clockRef, startImpl: () => new Promise(() => {}) }); // process dies mid-start
  const { id } = a.routines.create(OWNER, input());
  a.routines.enable(OWNER, id);
  clockRef.now += 61 * MIN;
  a.routines.tick();
  await new Promise(r => setImmediate(r));
  assert.ok(store.loadRoutines()[0].claim, 'claim persisted before start');

  const b = harness({ store, clockRef });
  const r = b.routines.get(OWNER, id);
  assert.equal(r.claim, null);
  assert.equal(r.nextRunAt, null);
  assert.equal(r.lastResult.status, 'interrupted');
  assert.match(r.blocker.reason, /stopped while starting/);
  clockRef.now += 5 * 60 * MIN;
  await b.routines.tick();
  assert.equal(b.starts.length, 0);
  const [item] = b.routines.inboxItems(OWNER);
  assert.equal(item.id, id);
  assert.equal(item.status, 'blocked');
  assert.equal(item.routine, true);
  assert.deepEqual(b.routines.inboxItems('someone-else'), []);

  // Owner resumes: blocker cleared, schedule rearmed from now.
  const resumed = b.routines.enable(OWNER, id);
  assert.equal(resumed.blocker, null);
  assert.equal(resumed.nextRunAt, clockRef.now + 60 * MIN);
});

test('restart adopts a run that the interrupted claim already created', async () => {
  const store = memoryRoutineStore(), clockRef = { now: T0 };
  const a = harness({ store, clockRef, startImpl: () => new Promise(() => {}) });
  const { id } = a.routines.create(OWNER, input());
  a.routines.enable(OWNER, id);
  clockRef.now += 61 * MIN;
  a.routines.tick();
  await new Promise(r => setImmediate(r));
  const claimId = store.loadRoutines()[0].claim.id;

  const seen = [];
  const b = harness({ store, clockRef, recoverClaim: claim => { seen.push(claim.id); return claim.id === claimId ? { id: 'run-orphan' } : null; } });
  b.runs.set('run-orphan', { status: 'working' });
  assert.deepEqual(seen, [claimId]);
  const r = b.routines.get(OWNER, id);
  assert.equal(r.activeRunId, 'run-orphan');
  assert.equal(r.blocker, null);
  assert.equal(r.claim, null);
  assert.ok(r.nextRunAt > clockRef.now);
  clockRef.now += 120 * MIN;
  await b.routines.tick();
  assert.equal(b.starts.length, 0, 'adopted run is live, so no overlap');
});

test('restart with a live active run waits; a finished one records its result', async () => {
  const store = memoryRoutineStore(), clockRef = { now: T0 };
  const a = harness({ store, clockRef });
  const { id } = a.routines.create(OWNER, input());
  a.routines.enable(OWNER, id);
  clockRef.now += 61 * MIN;
  await a.routines.tick();
  const b = harness({ store, clockRef, prefix: 'after-restart-' });
  b.runs.set('run-1', { status: 'working' });
  clockRef.now += 120 * MIN;
  await b.routines.tick();
  assert.equal(b.starts.length, 0);
  b.runs.set('run-1', { status: 'stopped', reason: 'Stopped by owner.' });
  // Same tick records the stopped result, then fires the overdue slot exactly once.
  const [r] = await b.routines.tick();
  assert.equal(b.starts.length, 1, 'overdue slot fires once after the run ends');
  assert.equal(r.activeRunId, 'after-restart-1');
  assert.equal(r.lastResult.status, 'started');
  assert.equal(r.blocker, null);
});

test('start errors and failed runs become Inbox blockers and stop the schedule', async () => {
  const h = harness({ startImpl: async () => { throw Error('Subscription preflight failed.'); } });
  const { id } = h.routines.create(OWNER, input());
  h.routines.enable(OWNER, id);
  h.clockRef.now += 61 * MIN;
  await h.routines.tick();
  let r = h.routines.get(OWNER, id);
  assert.equal(r.lastResult.status, 'start_failed');
  assert.match(r.blocker.reason, /Subscription preflight failed/);
  assert.equal(r.nextRunAt, null);
  assert.equal(r.claim, null);
  assert.equal(h.routines.inboxItems(OWNER).length, 1);

  const g = harness();
  const second = g.routines.create(OWNER, input());
  g.routines.enable(OWNER, second.id);
  g.clockRef.now += 61 * MIN;
  await g.routines.tick();
  g.runs.set('run-1', { status: 'failed', reason: 'Permission denied.' });
  await g.routines.tick();
  r = g.routines.get(OWNER, second.id);
  assert.equal(r.lastResult.status, 'failed');
  assert.match(r.blocker.reason, /Permission denied/);
  g.clockRef.now += 10 * 60 * MIN;
  await g.routines.tick();
  assert.equal(g.starts.length, 1);
  // Pause acknowledges the blocker without re-enabling.
  const paused = g.routines.pause(OWNER, second.id);
  assert.equal(paused.blocker, null);
  assert.equal(paused.enabled, false);
  g.routines.remove(OWNER, second.id);
  assert.equal(g.routines.list(OWNER).length, 0);
});

test('route contract merges blockers into the existing Inbox and maps resume/stop', async () => {
  const h = harness({ startImpl: async () => { throw Error('nope'); } });
  const handle = routineRoutes({ routines: h.routines, owner: OWNER, listRuns: () => [{ id: 'm-1' }] });
  const created = await handle('POST', '/api/routines', input());
  assert.equal(created.status, 201);
  const id = created.body.id;
  await handle('POST', `/api/routines/${id}/enable`);
  h.clockRef.now += 61 * MIN;
  await h.routines.tick();
  const runs = await handle('GET', '/api/managed/runs');
  assert.deepEqual(runs.body.map(x => x.id), [id, 'm-1']);
  assert.equal((await handle('GET', `/api/managed/runs/${id}`)).body.run.status, 'blocked');
  await assert.rejects(handle('POST', `/api/managed/runs/${id}/approve`), /resumed or stopped/);
  assert.equal((await handle('POST', `/api/managed/runs/${id}/resume`)).body.enabled, true);
  assert.equal(await handle('GET', '/api/other'), null);
});

test('managed starter only calls managed.create and never defaults the included-only confirmation', async () => {
  const calls = [];
  const managed = { create: x => { calls.push(x); return { id: 'r' }; }, detail: id => { if (id !== 'r') throw Error('x'); return { run: { status: 'done',completion:{head:'verified'} } }; } };
  const start = managedStarter(managed);
  start({ ...validateRoutine(input()), id: 'a' });
  start({ ...validateRoutine(input({ includedOnlyConfirmed: true })), id: 'b' });
  assert.equal('includedOnlyConfirmed' in calls[0], false);
  assert.equal(calls[1].includedOnlyConfirmed, true);
  assert.equal(calls[0].path, '/tmp/repo');
  const status = managedRunStatus(managed);
  assert.deepEqual(status('r'), { status: 'done', reason: '' });
  assert.equal(status('zzz'), null);
});

test('SQLite managed store persists routines with compare-and-swap', async t => {
  let openManagedStore;
  try { ({ openManagedStore } = await import('../managed-store.mjs')); } catch (err) {
    t.skip('node:sqlite unavailable: ' + err.message); return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'ws-routines-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'teams.sqlite'), clockRef = { now: T0 };
  let store = openManagedStore(file);
  const a = harness({ store, clockRef, startImpl: () => new Promise(() => {}) });
  const { id } = a.routines.create(OWNER, input());
  a.routines.enable(OWNER, id);
  const stale = store.loadRoutines()[0];
  // A writer holding version-1 loses the compare-and-swap.
  assert.equal(store.saveRoutine({ ...stale, version: stale.version }, stale.version - 1), false, 'stale write rejected');
  clockRef.now += 61 * MIN;
  a.routines.tick();
  await new Promise(r => setImmediate(r));
  store.close();

  store = openManagedStore(file); // process restart
  t.after(() => store.close());
  const b = harness({ store, clockRef });
  const r = b.routines.get(OWNER, id);
  assert.equal(r.lastResult.status, 'interrupted');
  assert.ok(r.blocker);
  b.routines.enable(OWNER, id);
  clockRef.now += 61 * MIN;
  await b.routines.tick();
  assert.equal(b.starts.length, 1);
  assert.equal(store.loadRoutines()[0].activeRunId, 'run-1');
});

// ---- Routines page wiring: static allowlist, CSP, navigation, Inbox (source-level, dependency-free) ----
const root = new URL('../', import.meta.url);
const read = rel => readFileSync(new URL(rel, root), 'utf8');
const EXPECTED_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; style-src-elem 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

test('server static allowlist serves the Routines page and its external script with correct types', () => {
  const src = read('server.mjs');
  assert.match(src, /'\/routines\.html':\['routines\.html','text\/html'\]/);
  assert.match(src, /'\/routines\.js':\['routines\.js','text\/javascript'\]/);
  // Every non-vendored allowlisted asset exists under public/ (catches typos in the map).
  for (const [, file] of src.matchAll(/'\/[\w.-]*':\['([\w.-]+)','text\/(?:html|javascript|css)'\]/g))
    assert.ok(existsSync(new URL('public/' + file, root)), 'missing public/' + file);
});

test('CSP header is unchanged and does not allow inline or eval scripts', () => {
  const src = read('server.mjs');
  const csps = [...src.matchAll(/(?:BASE_CSP|APP_CSP)="([^"]*)"/g)].map(m => m[1]);
  assert.deepEqual(csps, [EXPECTED_CSP,EXPECTED_CSP.replace("frame-ancestors","img-src 'self'; media-src 'self'; frame-src 'self'; frame-ancestors")], 'routine CSP unchanged; only main document can embed same-origin artifacts');
  assert.match(src,/let csp=type==='text\/html'[^\n]+APP_CSP:BASE_CSP/);
  assert.match(src,/Content-Security-Policy':csp/);
  const scriptSrc = EXPECTED_CSP.split(';').map(s => s.trim()).find(s => s.startsWith('script-src'));
  assert.equal(scriptSrc, "script-src 'self'");
  assert.doesNotMatch(src, /unsafe-eval|strict-dynamic|'nonce-|'sha256-/);
});

test('routines.html has no inline script or handlers and loads /routines.js; script parses', () => {
  const html = read('public/routines.html');
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 1);
  assert.match(scripts[0][1], /\bsrc="\/routines\.js"/);
  assert.match(scripts[0][1], /\btype="module"/);
  assert.equal(scripts[0][2].trim(), '', 'no inline script body');
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, 'no inline event handlers');
  assert.doesNotMatch(html, /javascript:/i);
  assert.match(html, /href="\/style\.css"/);
  assert.match(html, /href="\/#inbox"/);
  const js = read('public/routines.js');
  assert.doesNotThrow(() => new vm.Script(js, { filename: 'routines.js' }), 'routines.js is syntactically valid');
  assert.match(js, /\/api\/routines/);
});

test('server.mjs parses (a missing optional package is not a syntax error)', async () => {
  try { await import('../server.mjs'); } catch (err) {
    assert.ok(!(err instanceof SyntaxError), 'server.mjs syntax error: ' + err.message);
  }
});

test('home keeps exactly the two start choices and gains a Routines link outside the dialog', () => {
  const html = read('public/index.html');
  const group = /<div id="start-choices"[^>]*>([\s\S]*?)<\/div>/.exec(html);
  assert.ok(group);
  const buttons = [...group[1].matchAll(/<button\b[^>]*id="([^"]+)"[^>]*>([^<]*)<\/button>/g)].map(m => [m[1], m[2]]);
  assert.deepEqual(buttons, [['start-team', 'Start a team'], ['resume-session', 'Resume a session']]);
  const rail = /<aside class="rail"[^>]*>([\s\S]*?)<\/aside>/.exec(html);
  assert.match(rail[1], /<a id="open-routines"[^>]*href="\/routines\.html"[^>]*>Routines<\/a>/);
  assert.equal((html.match(/href="\/routines\.html"/g) || []).length, 1);
  assert.doesNotMatch(/<dialog id="create">[\s\S]*<\/dialog>/.exec(html)[0], /routines/i);
});

test('routine blockers served by the routes appear in the existing Inbox entries', async () => {
  const h = harness({ startImpl: async () => { throw Error('Permission preflight failed.'); } });
  const handle = routineRoutes({ routines: h.routines, owner: OWNER, listRuns: () => [{ id: 'm-1', status: 'working', decisions: [] }] });
  const { body: { id } } = await handle('POST', '/api/routines', input());
  await handle('POST', `/api/routines/${id}/enable`);
  h.clockRef.now += 61 * MIN;
  await h.routines.tick();
  const runs = (await handle('GET', '/api/managed/runs')).body;
  const entries = managedInboxEntries(runs);
  assert.equal(entries.length, 1, 'only the routine blocker needs attention');
  assert.equal(entries[0].kind, 'blocked');
  assert.equal(entries[0].run.id, id);
  assert.equal(entries[0].run.routine, true);
  assert.equal(entries[0].run.status, 'blocked');
  // Acknowledging the blocker (pause) removes it from the Inbox.
  await handle('POST', `/api/routines/${id}/pause`);
  assert.deepEqual(managedInboxEntries((await handle('GET', '/api/managed/runs')).body), []);
});
