import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { main, makeHttpTransport, classifyRun, loadConfig, profileOf } from '../workstreams-cli.mjs';

const SRC = '11111111-2222-4333-8444-555555555555';
const RUN = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const WS = 'ab'.repeat(32);
const IDH = 'cd'.repeat(32);
const PID = 'p_0123456789abcdef';

// Scratch root: the OS temp dir when writable, else a gitignored dir in the checkout
// (some agent sandboxes deny writes to the system temp dir). Removed after the run.
const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const created = [];
function scratchRoot() {
  for (const base of [os.tmpdir(), path.join(repoRoot, '.local', 'cli-test-tmp')]) {
    try {
      fs.mkdirSync(base, { recursive: true });
      const dir = fs.mkdtempSync(path.join(base, 'ws-cli-'));
      created.push(dir);
      return fs.realpathSync(dir);
    } catch { /* try next */ }
  }
  throw new Error('No writable scratch directory.');
}
test.after(() => { for (const d of created) fs.rmSync(d, { recursive: true, force: true }); });

function setup() {
  const tmp = scratchRoot();
  const cfgDir = path.join(tmp, 'cfg');
  const cfgFile = path.join(cfgDir, 'cli.json');
  const env = { HOME: tmp, WORKSTREAMS_CLI_CONFIG: cfgFile };
  return { tmp, cfgDir, cfgFile, env };
}

function writeCfg(ctx, over = {}, mode = 0o600) {
  fs.mkdirSync(ctx.cfgDir, { recursive: true, mode: 0o700 });
  const cfg = { version: 1, reuseSubscriptionFromRunId: SRC, plan: 'team', workspace: WS, fableIncludedConfirmed: true, configuredAt: '2026-01-01T00:00:00.000Z', ...over };
  fs.writeFileSync(ctx.cfgFile, JSON.stringify(cfg), { mode });
  fs.chmodSync(ctx.cfgFile, mode);
  return cfg;
}

function fakeTransport(handler) {
  const calls = [];
  const transport = async req => {
    calls.push({ method: req.method, path: req.path, body: req.body === undefined ? undefined : structuredClone(req.body) });
    return handler(req, calls.length);
  };
  return { transport, calls };
}

async function run(ctx, argv, { handler = () => ({ status: 500, body: { error: 'unexpected' } }), ...extra } = {}) {
  const { transport, calls } = fakeTransport(handler);
  let out = ''; let err = '';
  const sleeps = [];
  let clock = 1_000_000;
  const code = await main(argv, {
    transport,
    env: ctx.env,
    cwd: ctx.tmp,
    homedir: () => ctx.tmp,
    stdout: { write: s => { out += s; } },
    stderr: { write: s => { err += s; } },
    stdin: null,
    sleep: async ms => { sleeps.push(ms); clock += ms; },
    now: () => clock,
    ...extra,
  });
  let json = null;
  if (out.trim() && !out.startsWith('Usage')) json = JSON.parse(out);
  return { code, out, err, json, calls, sleeps };
}

function baseRun(over = {}) {
  return {
    id: RUN, title: 'T', status: 'working', updatedAt: '2026-02-02T00:00:00.000Z', reason: null,
    agents: [
      { id: 'lead-1', role: 'lead', assignment: 'coordinate', status: 'running', reason: null },
      { id: 'impl-1', role: 'implementor', assignment: 'x'.repeat(500), status: 'running', reason: null, title: 'Track 1' },
    ],
    decisions: [], hostRequests: [], evidence: { ok: true, head: 'abc', reason: null, stale: false, secret: 'nope' },
    providerAccount: { plan: 'team', workspace: WS, email: 'private@example.com' },
    ...over,
  };
}
// Real runtime shapes (managed-runtime.mjs): completion {head, checks, summary, at}; evidence {ok, head, stale?, reason, ...}.
const COMPLETION = { head: 'abc', checks: ['check-1'], summary: 'ok', at: '2026-02-02T00:00:00.000Z' };
const verifiedDone = (over = {}) => baseRun({ status: 'done', completion: { ...COMPLETION }, ...over });
// Real dialogue shape (managed-store.mjs dialogue()): ascending by seq, {seq, role:'user'|'lead', at, text}.
const realDialogue = () => [
  { seq: 3, role: 'lead', at: '2026-03-01T00:00:00.000Z', text: 'older lead note' },
  { seq: 5, role: 'user', at: '2026-03-02T00:00:00.000Z', text: 'older direction' },
  { seq: 8, role: 'lead', at: '2026-03-03T00:00:00.000Z', text: 'M'.repeat(2500) },
  { seq: 9, role: 'user', at: '2026-03-04T00:00:00.000Z', text: 'do X' },
];
const detail = (run, extra = {}) => ({ status: 200, body: { run, events: [{ type: 'secret_event', data: { token: 'zzz' } }], dialogue: [], workspace: { secret: true }, ...extra } });

test('help prints usage to stdout and exits 0; no command exits 1 on stderr', async () => {
  const ctx = setup();
  for (const a of [['--help'], ['-h'], ['help'], ['start', '--help']]) {
    const r = await run(ctx, a);
    assert.equal(r.code, 0);
    assert.match(r.out, /^Usage: workstreams/);
    assert.equal(r.calls.length, 0);
  }
  const r = await run(ctx, []);
  assert.equal(r.code, 1);
  assert.equal(r.out, '');
  assert.match(r.err, /Usage/);
});

test('missing, malformed, or group-readable config fails closed with no request', async () => {
  const ctx = setup();
  const argv = ['start', '--goal', 'g', '--repo', ctx.tmp, '--check', '["node","--test"]'];
  let r = await run(ctx, argv);
  assert.equal(r.code, 1);
  assert.equal(r.calls.length, 0);
  assert.match(r.err, /workstreams configure --from-run <id>/);
  assert.match(r.err, /human-only/);
  assert.equal(r.out, '');

  writeCfg(ctx, {}, 0o640);
  r = await run(ctx, argv);
  assert.equal(r.code, 1); assert.equal(r.calls.length, 0); assert.match(r.err, /0600/);

  fs.writeFileSync(ctx.cfgFile, '{not json', { mode: 0o600 }); fs.chmodSync(ctx.cfgFile, 0o600);
  r = await run(ctx, argv);
  assert.equal(r.code, 1); assert.equal(r.calls.length, 0);

  writeCfg(ctx, { plan: 'pro' });
  r = await run(ctx, argv);
  assert.equal(r.code, 1); assert.equal(r.calls.length, 0);

  for (const cmd of [['list'], ['status', RUN], ['wait', RUN], ['message', RUN, '--text', 'hi']]) {
    fs.rmSync(ctx.cfgFile, { force: true });
    r = await run(ctx, cmd);
    assert.equal(r.code, 1, cmd[0]); assert.equal(r.calls.length, 0, cmd[0]);
    assert.match(r.err, /configure --from-run/);
  }
});

const sourceRun = (over = {}) => ({ status: 200, body: { run: { id: SRC, status: 'done', agents: [], providerAccount: { plan: 'team', workspace: WS }, includedOnlyConfirmed: true, fableIncludedConfirmed: true, ...over }, events: [], dialogue: [] } });

test('configure writes 0600 file under 0700 dir with exact fields', async () => {
  const ctx = setup();
  const r = await run(ctx, ['configure', '--from-run', SRC], { handler: () => sourceRun() });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.calls, [{ method: 'GET', path: `/api/managed/runs/${SRC}`, body: undefined }]);
  assert.deepEqual(r.json, { configPath: ctx.cfgFile, reuseSubscriptionFromRunId: SRC, plan: 'team', fableIncludedConfirmed: true, url: `http://127.0.0.1:4320/#managed/${SRC}` });
  const st = fs.statSync(ctx.cfgFile);
  assert.equal(st.mode & 0o777, 0o600);
  assert.equal(fs.statSync(ctx.cfgDir).mode & 0o777, 0o700);
  const cfg = JSON.parse(fs.readFileSync(ctx.cfgFile, 'utf8'));
  assert.deepEqual(Object.keys(cfg).sort(), ['configuredAt', 'fableIncludedConfirmed', 'plan', 'reuseSubscriptionFromRunId', 'version', 'workspace']);
  assert.equal(cfg.version, 1); assert.equal(cfg.plan, 'team'); assert.equal(cfg.workspace, WS);
  assert.equal(cfg.reuseSubscriptionFromRunId, SRC); assert.equal(cfg.fableIncludedConfirmed, true);
  assert.equal(cfg.configuredAt, new Date(1_000_000).toISOString());
  assert.ok(!JSON.stringify(cfg).includes('email'));

  // Refuse overwrite without --replace (no request made).
  const again = await run(ctx, ['configure', '--from-run', SRC], { handler: () => sourceRun({ fableIncludedConfirmed: false }) });
  assert.equal(again.code, 1); assert.equal(again.calls.length, 0); assert.match(again.err, /--replace/);
  // --replace works and records fable=false.
  const rep = await run(ctx, ['configure', '--from-run', SRC, '--replace'], { handler: () => sourceRun({ fableIncludedConfirmed: false }) });
  assert.equal(rep.code, 0, rep.err);
  assert.equal(JSON.parse(fs.readFileSync(ctx.cfgFile, 'utf8')).fableIncludedConfirmed, false);
  assert.equal(fs.statSync(ctx.cfgFile).mode & 0o777, 0o600);
});

test('configure refuses a symlink target even with --replace', async () => {
  const ctx = setup();
  fs.mkdirSync(ctx.cfgDir, { recursive: true, mode: 0o700 });
  const victim = path.join(ctx.tmp, 'victim.txt');
  fs.writeFileSync(victim, 'keep');
  fs.symlinkSync(victim, ctx.cfgFile);
  for (const extra of [[], ['--replace']]) {
    const r = await run(ctx, ['configure', '--from-run', SRC, ...extra], { handler: () => sourceRun() });
    assert.equal(r.code, 1); assert.match(r.err, /symlink/);
  }
  assert.equal(fs.readFileSync(victim, 'utf8'), 'keep');
  // A symlinked config also fails closed at load time.
  const r = await run(ctx, ['list']);
  assert.equal(r.code, 1); assert.equal(r.calls.length, 0);
});

test('configure rejects non-team, bad fingerprint, unconfirmed source, and bad uuid', async () => {
  const cases = [
    sourceRun({ providerAccount: { plan: 'pro', workspace: WS } }),
    sourceRun({ providerAccount: undefined }),
    sourceRun({ providerAccount: { plan: 'team', workspace: 'XYZ' } }),
    sourceRun({ providerAccount: { plan: 'team', workspace: WS.toUpperCase() } }),
    sourceRun({ includedOnlyConfirmed: false }),
    sourceRun({ includedOnlyConfirmed: 'true' }),
    { status: 404, body: { error: 'Run not found.' } },
  ];
  for (const res of cases) {
    const ctx = setup();
    const r = await run(ctx, ['configure', '--from-run', SRC], { handler: () => res });
    assert.equal(r.code, 1, JSON.stringify(res));
    assert.equal(r.out, '');
    assert.ok(!fs.existsSync(ctx.cfgFile));
    assert.ok(r.calls.every(c => c.method === 'GET'));
  }
  const ctx = setup();
  const r = await run(ctx, ['configure', '--from-run', 'not-a-uuid']);
  assert.equal(r.code, 1); assert.equal(r.calls.length, 0); assert.match(r.err, /UUID/);
});

const createdRun = { status: 201, body: { id: RUN, title: 'Fix the bug', status: 'planning', agents: [] } };

test('start sends exact payload with defaults (fable lead when confirmed) and prints id/url', async () => {
  const ctx = setup(); writeCfg(ctx);
  const r = await run(ctx, ['start', '--goal', 'Fix the bug\nmore detail', '--repo', ctx.tmp,
    '--check', '["node","--test","test/a.test.mjs"]', '--check=["npm","test"]'], { handler: () => createdRun });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.calls.length, 1);
  assert.deepEqual(r.calls[0], { method: 'POST', path: '/api/managed/runs', body: {
    title: 'Fix the bug', goal: 'Fix the bug\nmore detail', path: ctx.tmp,
    checks: [{ command: 'node', args: ['--test', 'test/a.test.mjs'] }, { command: 'npm', args: ['test'] }],
    leadModel: 'fable', implementorModel: 'opus', reuseSubscriptionFromRunId: SRC,
  } });
  assert.deepEqual(Object.keys(r.calls[0].body), ['title', 'goal', 'path', 'checks', 'leadModel', 'implementorModel', 'reuseSubscriptionFromRunId']);
  assert.deepEqual(r.json, { id: RUN, title: 'Fix the bug', status: 'planning', state: 'working', url: `http://127.0.0.1:4320/#managed/${RUN}`, reuseSubscriptionFromRunId: SRC, profile: null });
});

test('start: opus lead when fable not confirmed, guidance/title passthrough, port env, default repo via git', async () => {
  const ctx = setup(); writeCfg(ctx, { fableIncludedConfirmed: false });
  ctx.env.WORKSTREAMS_PORT = '5555';
  const gitCalls = [];
  const execFile = (cmd, args, opts, cb) => { gitCalls.push({ cmd, args, opts }); cb(null, ctx.tmp + '\n', ''); };
  const long = 'L'.repeat(150);
  const r = await run(ctx, ['start', '--goal', long, '--guidance', 'be careful', '--check', '["node","--test"]'], { handler: () => createdRun, execFile });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(gitCalls.map(c => [c.cmd, c.args, c.opts.cwd, c.opts.shell]), [['git', ['rev-parse', '--show-toplevel'], ctx.tmp, false]]);
  const body = r.calls[0].body;
  assert.equal(body.title, 'L'.repeat(100));
  assert.equal(body.guidance, 'be careful');
  assert.equal(body.leadModel, 'opus'); assert.equal(body.implementorModel, 'opus');
  assert.equal(body.path, ctx.tmp);
  assert.ok(!('includedOnlyConfirmed' in body)); assert.ok(!('fableIncludedConfirmed' in body)); assert.ok(!('limits' in body));
  assert.equal(r.json.url, `http://127.0.0.1:5555/#managed/${RUN}`);

  const t = await run(ctx, ['start', '--goal', 'g', '--title', 'Custom', '--repo', ctx.tmp, '--lead-model', 'sonnet', '--implementor-model', 'haiku', '--check', '["make"]'], { handler: () => createdRun });
  assert.equal(t.code, 0, t.err);
  assert.deepEqual([t.calls[0].body.title, t.calls[0].body.leadModel, t.calls[0].body.implementorModel], ['Custom', 'sonnet', 'haiku']);
  assert.deepEqual(t.calls[0].body.checks, [{ command: 'make', args: [] }]);

  const ng = await run(ctx, ['start', '--goal', 'g', '--check', '["node"]'], { handler: () => createdRun, execFile: (c, a, o, cb) => cb(new Error('not a repo')) });
  assert.equal(ng.code, 1); assert.equal(ng.calls.length, 0); assert.match(ng.err, /--repo/);
});

test('start: goal from file and stdin', async () => {
  const ctx = setup(); writeCfg(ctx);
  const gf = path.join(ctx.tmp, 'goal.md');
  fs.writeFileSync(gf, 'From file\nbody\n');
  let r = await run(ctx, ['start', '--goal-file', 'goal.md', '--repo', '.', '--check', '["node"]'], { handler: () => createdRun });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.calls[0].body.goal, 'From file\nbody');
  assert.equal(r.calls[0].body.title, 'From file');
  assert.equal(r.calls[0].body.path, ctx.tmp);
  r = await run(ctx, ['start', '--goal-stdin', '--repo', ctx.tmp, '--check', '["node"]'], { handler: () => createdRun, stdin: (async function* () { yield Buffer.from('From stdin'); })() });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.calls[0].body.goal, 'From stdin');
});

test('start transport failure: exactly one POST, exit 1, tells user to run list, never retries', async () => {
  const ctx = setup(); writeCfg(ctx);
  const r = await run(ctx, ['start', '--goal', 'g', '--repo', ctx.tmp, '--check', '["node"]'], { handler: () => { throw new Error('socket hang up'); } });
  assert.equal(r.code, 1);
  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0].method, 'POST');
  assert.match(r.err, /may or may not exist/);
  assert.match(r.err, /workstreams list/);
  assert.equal(r.out, '');
  assert.equal(r.sleeps.length, 0);
  const s = await run(ctx, ['start', '--goal', 'g', '--repo', ctx.tmp, '--check', '["node"]'], { handler: () => ({ status: 502, body: null }) });
  assert.equal(s.code, 1); assert.equal(s.calls.length, 1); assert.match(s.err, /workstreams list/);
  const v = await run(ctx, ['start', '--goal', 'g', '--repo', ctx.tmp, '--check', '["node"]'], { handler: () => ({ status: 400, body: { error: 'Bad check.' } }) });
  assert.equal(v.code, 1); assert.equal(v.calls.length, 1); assert.match(v.err, /Bad check/);
});

test('start: fable requested without confirmation, and validation errors, make no request', async () => {
  const ctx = setup(); writeCfg(ctx, { fableIncludedConfirmed: false });
  const base = ['start', '--goal', 'g', '--repo', ctx.tmp];
  const bad = [
    [...base, '--check', '["node"]', '--lead-model', 'fable'],
    [...base, '--check', '["node"]', '--implementor-model', 'fable'],
    [...base, '--check', '["node"]', '--lead-model', 'gpt'],
    base,
    [...base, '--check', 'node --test'],
    [...base, '--check', '[]'],
    [...base, '--check', '["node",""]'],
    [...base, '--check', '["node",1]'],
    [...base, '--check', '{"command":"node"}'],
    [...base, '--check', '"node"'],
    ['start', '--goal', 'g', '--repo', path.join(ctx.tmp, 'nope'), '--check', '["node"]'],
    ['start', '--repo', ctx.tmp, '--check', '["node"]'],
    ['start', '--goal', 'g', '--goal-stdin', '--repo', ctx.tmp, '--check', '["node"]'],
    [...base, '--check', '["node"]', '--url', 'http://evil'],
    [...base, '--check', '["node"]', 'extra'],
  ];
  for (const argv of bad) {
    const r = await run(ctx, argv, { handler: () => createdRun });
    assert.equal(r.code, 1, argv.join(' '));
    assert.equal(r.calls.length, 0, argv.join(' '));
    assert.equal(r.out, '');
    assert.ok(r.err.trim().split('\n').length === 1, r.err);
  }
});

test('invalid WORKSTREAMS_PORT and invalid uuids exit 1 without requests', async () => {
  const ctx = setup(); writeCfg(ctx);
  for (const p of ['0', '65536', 'abc', '80.5', '-1', ' 80', '1e3']) {
    ctx.env.WORKSTREAMS_PORT = p;
    const r = await run(ctx, ['list'], { handler: () => ({ status: 200, body: [] }) });
    assert.equal(r.code, 1, p); assert.equal(r.calls.length, 0); assert.match(r.err, /WORKSTREAMS_PORT/);
  }
  delete ctx.env.WORKSTREAMS_PORT;
  for (const argv of [['status', 'abc'], ['wait', '../etc'], ['message', 'x', '--text', 'hi'], ['status'], ['status', RUN, RUN]]) {
    const r = await run(ctx, argv);
    assert.equal(r.code, 1, argv.join(' ')); assert.equal(r.calls.length, 0);
  }
  const u = await run(ctx, ['frobnicate']);
  assert.equal(u.code, 1); assert.match(u.err, /Unknown command/);
});

test('list filters intake items and returns minimal fields in server order', async () => {
  const ctx = setup(); writeCfg(ctx);
  const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const stale = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const body = [
    { id: 'intake-1', kind: 'intake', title: 'draft idea' },
    { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', status: 'pending' },
    baseRun({ status: 'review' }),
    verifiedDone({ id: other, title: 'Two', profileId: PID, profileLabel: 'Work' }),
    verifiedDone({ id: stale, title: 'Three', evidence: { ok: true, head: 'abc', stale: true, reason: null } }),
  ];
  const r = await run(ctx, ['list'], { handler: () => ({ status: 200, body }) });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.calls, [{ method: 'GET', path: '/api/managed/runs', body: undefined }]);
  assert.deepEqual(r.json, [
    { id: RUN, title: 'T', status: 'review', state: 'attention', url: `http://127.0.0.1:4320/#managed/${RUN}`, updatedAt: '2026-02-02T00:00:00.000Z', profile: null },
    { id: other, title: 'Two', status: 'done', state: 'done', url: `http://127.0.0.1:4320/#managed/${other}`, updatedAt: '2026-02-02T00:00:00.000Z', profile: { id: PID, label: 'Work' } },
    { id: stale, title: 'Three', status: 'done', state: 'attention', url: `http://127.0.0.1:4320/#managed/${stale}`, updatedAt: '2026-02-02T00:00:00.000Z', profile: null },
  ]);
  assert.ok(!r.out.includes('private@example.com'));
});

test('status summary: real ascending dialogue picks highest-seq lead/user entries; pending items; no private data', async () => {
  const ctx = setup(); writeCfg(ctx);
  const run1 = baseRun({
    status: 'decision', reason: 'needs approval',
    decisions: [{ id: 'd1', kind: 'acceptance', text: 'Approve?', status: 'pending' }, { id: 'd0', kind: 'acceptance', text: 'old', status: 'approved' }],
    hostRequests: [{ id: 'h1', kind: 'install', status: 'pending', secret: 'x' }, { id: 'h0', kind: 'x', status: 'done' }],
    completion: { ...COMPLETION },
  });
  const r = await run(ctx, ['status', RUN], { handler: () => detail(run1, { dialogue: realDialogue() }) });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.calls, [{ method: 'GET', path: `/api/managed/runs/${RUN}`, body: undefined }]);
  assert.deepEqual(Object.keys(r.json), ['id', 'title', 'status', 'state', 'url', 'reason', 'currentTask', 'running', 'pendingDecisions', 'pendingHostRequests', 'latestLeadMessage', 'latestDirection', 'completion', 'evidence', 'updatedAt', 'profile']);
  assert.equal(r.json.profile, null);
  assert.equal(r.json.state, 'attention');
  assert.deepEqual(r.json.currentTask, { agentId: 'impl-1', role: 'implementor', title: 'Track 1', assignment: 'x'.repeat(300) });
  assert.equal(r.json.running, true);
  assert.deepEqual(r.json.pendingDecisions, [{ id: 'd1', kind: 'acceptance', text: 'Approve?' }]);
  assert.deepEqual(r.json.pendingHostRequests, [{ id: 'h1', kind: 'install' }]);
  assert.deepEqual(r.json.latestLeadMessage, { text: 'M'.repeat(2000), at: '2026-03-03T00:00:00.000Z' });
  assert.deepEqual(r.json.latestDirection, { text: 'do X', at: '2026-03-04T00:00:00.000Z' });
  assert.deepEqual(r.json.completion, COMPLETION);
  assert.deepEqual(r.json.evidence, { ok: true, head: 'abc', reason: null, stale: false });
  assert.ok(!r.out.includes('M'.repeat(2001)));
  for (const s of ['private@example.com', 'secret', 'zzz', 'events', 'workspace', 'coordinate', 'older lead note', 'older direction', '"seq"', '"role": "lead"', '"role": "user"']) assert.ok(!r.out.includes(s), s);

  // Highest seq wins regardless of array position; 'human' is accepted as a user alias.
  const shuffled = [
    { seq: 20, role: 'human', at: '2026-04-02T00:00:00.000Z', text: 'newest human' },
    { seq: 21, role: 'lead', at: '2026-04-03T00:00:00.000Z', text: 'newest lead' },
    { seq: 4, role: 'user', at: '2026-04-01T00:00:00.000Z', text: 'old user' },
    { seq: 2, role: 'lead', at: '2026-03-31T00:00:00.000Z', text: 'old lead' },
    { seq: 30, role: 'system', at: '2026-04-04T00:00:00.000Z', text: 'not dialogue' },
  ];
  const s = await run(ctx, ['status', RUN], { handler: () => detail(baseRun(), { dialogue: shuffled }) });
  assert.deepEqual(s.json.latestLeadMessage, { text: 'newest lead', at: '2026-04-03T00:00:00.000Z' });
  assert.deepEqual(s.json.latestDirection, { text: 'newest human', at: '2026-04-02T00:00:00.000Z' });
  assert.ok(!s.out.includes('not dialogue'));

  // The old type/data.text shape is no longer read.
  const legacy = [{ type: 'lead_message', data: { text: 'legacy' }, at: '2026-03-03T00:00:00.000Z' }];
  const l = await run(ctx, ['status', RUN], { handler: () => detail(baseRun(), { dialogue: legacy }) });
  assert.equal(l.json.latestLeadMessage, null);
  assert.equal(l.json.latestDirection, null);

  const empty = await run(ctx, ['status', RUN], { handler: () => detail(baseRun({ agents: [], evidence: undefined })) });
  assert.equal(empty.json.currentTask, null);
  assert.equal(empty.json.running, false);
  assert.equal(empty.json.latestLeadMessage, null);
  assert.equal(empty.json.latestDirection, null);
  assert.equal(empty.json.completion, null);
  assert.equal(empty.json.evidence, null);
  assert.equal(empty.json.state, 'working');

  const nf = await run(ctx, ['status', RUN], { handler: () => ({ status: 404, body: { error: 'Run not found.' } }) });
  assert.equal(nf.code, 1); assert.match(nf.err, /Run not found/);
});

test('message posts exactly {text} and reports the last direction id from the run copy', async () => {
  const ctx = setup(); writeCfg(ctx);
  const text = 'Please focus on tests; $(rm -rf /)';
  const runCopy = baseRun({ direction: [
    { id: 'dir-old', text: 'earlier', createdAt: '2026-03-01T00:00:00.000Z' },
    { id: 'dir-new', text, createdAt: '2026-03-02T00:00:00.000Z' },
  ] });
  const r = await run(ctx, ['message', RUN, '--text', text], { handler: () => ({ status: 200, body: runCopy }) });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.calls, [{ method: 'POST', path: `/api/managed/runs/${RUN}/direction`, body: { text } }]);
  assert.deepEqual(Object.keys(r.calls[0].body), ['text']);
  assert.deepEqual(r.json, { id: RUN, status: 'working', state: 'working', url: `http://127.0.0.1:4320/#managed/${RUN}`, directionId: 'dir-new', text });
  assert.ok(!r.out.includes('earlier'));
  // A {run} wrapper is tolerated; no direction array -> null.
  const w = await run(ctx, ['message', RUN, '--text', 'hi'], { handler: () => ({ status: 200, body: { run: runCopy } }) });
  assert.equal(w.code, 0, w.err); assert.equal(w.json.directionId, 'dir-new');
  const n = await run(ctx, ['message', RUN, '--text', 'hi'], { handler: () => ({ status: 200, body: baseRun() }) });
  assert.equal(n.code, 0, n.err); assert.equal(n.json.directionId, null);
  const h = await run(ctx, ['message', RUN, '--text', '-h'], { handler: () => ({ status: 200, body: baseRun() }) });
  assert.equal(h.code, 0, h.err); assert.deepEqual(h.calls[0].body, { text: '-h' });
  const e = await run(ctx, ['message', RUN]);
  assert.equal(e.code, 1); assert.equal(e.calls.length, 0);
});

test('wait: verified done -> 0; done without completion -> 2', async () => {
  const ctx = setup(); writeCfg(ctx);
  let n = 0;
  const r = await run(ctx, ['wait', RUN], { handler: () => (++n < 3 ? detail(baseRun(), { dialogue: realDialogue() }) : detail(verifiedDone(), { dialogue: realDialogue() })) });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.calls.length, 3);
  assert.ok(r.calls.every(c => c.method === 'GET'));
  assert.deepEqual(r.sleeps, [2000, 2000]);
  assert.equal(r.json.state, 'done');
  assert.deepEqual(r.json.latestLeadMessage, { text: 'M'.repeat(2000), at: '2026-03-03T00:00:00.000Z' });
  assert.deepEqual(r.json.latestDirection, { text: 'do X', at: '2026-03-04T00:00:00.000Z' });
  assert.ok(!r.out.includes('older lead note'));
  const d = await run(ctx, ['wait', RUN], { handler: () => detail(baseRun({ status: 'done' })) });
  assert.equal(d.code, 2); assert.equal(d.json.state, 'attention'); assert.match(d.json.attention, /without verified completion/);
});

test('wait: done with unverified completion -> 2 (stale, mismatched, failed, missing evidence, pending items)', async () => {
  const ctx = setup(); writeCfg(ctx);
  const cases = [
    ['stale', verifiedDone({ evidence: { ok: true, head: 'abc', stale: true, reason: null } }), /stale/],
    ['head mismatch', verifiedDone({ evidence: { ok: true, head: 'def', stale: false, reason: null } }), /does not match/],
    ['evidence not ok', verifiedDone({ evidence: { ok: false, head: 'abc', stale: false, reason: 'check-1 failed' } }), /without verified completion/],
    ['evidence missing', verifiedDone({ evidence: undefined }), /without verified completion/],
    ['evidence ok truthy not true', verifiedDone({ evidence: { ok: 'true', head: 'abc' } }), /without verified completion/],
    ['completion without head', baseRun({ status: 'done', completion: { summary: 'trust me' } }), /without verified completion/],
    ['arbitrary completion', baseRun({ status: 'done', completion: { anything: 1 }, evidence: { ok: true, head: undefined } }), /without verified completion/],
    ['pending decision', verifiedDone({ decisions: [{ id: 'd', kind: 'acceptance', text: 'Approve?', status: 'pending' }] }), /pending decision/],
    ['pending host request', verifiedDone({ hostRequests: [{ id: 'h', kind: 'install', status: 'pending' }] }), /pending host request/],
  ];
  for (const [label, r0, re] of cases) {
    const r = await run(ctx, ['wait', RUN], { handler: () => detail(r0) });
    assert.equal(r.code, 2, label);
    assert.equal(r.json.state, 'attention', label);
    assert.equal(r.calls.length, 1, label);
    assert.ok(r.calls.every(c => c.method === 'GET'), label);
    assert.match(r.json.attention, re, label);
  }
});

test('wait: review, pending decision and pending host request -> 2 without POST', async () => {
  const ctx = setup(); writeCfg(ctx);
  const cases = [
    [baseRun({ status: 'review' }), /status review/],
    [baseRun({ status: 'working', decisions: [{ id: 'd', kind: 'acceptance', text: 'Approve?', status: 'pending' }] }), /pending decision/],
    [baseRun({ status: 'working', hostRequests: [{ id: 'h', kind: 'install', status: 'pending' }] }), /pending host request/],
    [baseRun({ status: 'blocked', reason: 'no access' }), /no access/],
    [baseRun({ status: 'paused' }), /paused/],
    [baseRun({ status: 'failed' }), /failed/],
  ];
  for (const [r0, re] of cases) {
    const r = await run(ctx, ['wait', RUN], { handler: () => detail(r0) });
    assert.equal(r.code, 2, r0.status);
    assert.equal(r.calls.length, 1);
    assert.ok(r.calls.every(c => c.method === 'GET'));
    assert.match(r.json.attention, re);
  }
});

test('wait: timeout -> 3 with no POST; timeout validation', async () => {
  const ctx = setup(); writeCfg(ctx);
  const r = await run(ctx, ['wait', RUN, '--timeout', '5'], { handler: () => detail(baseRun({ status: 'verifying' })) });
  assert.equal(r.code, 3);
  assert.ok(r.calls.length >= 2);
  assert.ok(r.calls.every(c => c.method === 'GET'));
  assert.deepEqual(r.sleeps, [2000, 2000, 1000]);
  assert.equal(r.json.state, 'working');
  assert.equal(r.json.timedOut, true);
  for (const t of ['0', '86401', '1.5', 'abc', '-3', '']) {
    const v = await run(ctx, ['wait', RUN, '--timeout', t]);
    assert.equal(v.code, 1, t); assert.equal(v.calls.length, 0);
  }
  const te = await run(ctx, ['wait', RUN], { handler: () => { throw new Error('ECONNREFUSED'); } });
  assert.equal(te.code, 1); assert.equal(te.calls.length, 1); assert.match(te.err, /Cannot reach/);
});

test('classifyRun', () => {
  const comp = { head: 'h', checks: ['check-1'], summary: 's', at: 't' };
  const ev = { ok: true, head: 'h', stale: false, reason: null };
  assert.equal(classifyRun({ status: 'done', completion: comp, evidence: ev }), 'done');
  assert.equal(classifyRun({ status: 'done', completion: comp, evidence: { ok: true, head: 'h' } }), 'done');
  assert.equal(classifyRun({ status: 'done', completion: { head: 'h' } }), 'attention');
  assert.equal(classifyRun({ status: 'done', completion: comp, evidence: { ...ev, stale: true } }), 'attention');
  assert.equal(classifyRun({ status: 'done', completion: comp, evidence: { ...ev, head: 'other' } }), 'attention');
  assert.equal(classifyRun({ status: 'done', completion: comp, evidence: { ...ev, ok: false } }), 'attention');
  assert.equal(classifyRun({ status: 'done', completion: { anything: true }, evidence: { ok: true } }), 'attention');
  assert.equal(classifyRun({ status: 'done', completion: comp, evidence: ev, decisions: [{ status: 'pending' }] }), 'attention');
  assert.equal(classifyRun({ status: 'done', completion: comp, evidence: ev, hostRequests: [{ status: 'pending' }] }), 'attention');
  assert.equal(classifyRun({ status: 'done' }), 'attention');
  assert.equal(classifyRun({ status: 'review', completion: comp, evidence: ev }), 'attention');
  for (const s of ['draft', 'planning', 'working', 'waiting', 'verifying']) assert.equal(classifyRun({ status: s }), 'working');
  for (const s of ['decision', 'review', 'blocked', 'paused', 'failed', 'stopped', 'weird']) assert.equal(classifyRun({ status: s }), 'attention');
  assert.equal(classifyRun({ status: 'working', decisions: [{ status: 'pending' }] }), 'attention');
  assert.equal(classifyRun({ status: 'working', decisions: [{ status: 'approved' }] }), 'working');
  assert.equal(classifyRun({ status: 'working', hostRequests: [{ status: 'pending' }] }), 'attention');
});

// ---- Named Claude account profiles (--account, v2 config) ----

const accountFile = (ctx, name) => path.join(ctx.tmp, '.config', 'workstreams', 'accounts', `${name}.json`);
function writeAccountCfg(ctx, name, over = {}, mode = 0o600) {
  const file = accountFile(ctx, name);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const cfg = { version: 2, reuseSubscriptionFromRunId: SRC, plan: 'max', workspace: null, identity: IDH, profileId: PID, profileLabel: 'Personal', fableIncludedConfirmed: false, configuredAt: '2026-01-01T00:00:00.000Z', ...over };
  fs.writeFileSync(file, JSON.stringify(cfg), { mode });
  fs.chmodSync(file, mode);
  return { file, cfg };
}

test('configure --account writes a v2 config under accounts/ (0700 dir, 0600 file) from a named personal profile run', async () => {
  const ctx = setup();
  const src = sourceRun({ providerAccount: { plan: 'max', workspace: null, identity: IDH, email: 'me@example.com' }, profileId: PID, profileLabel: 'Personal', fableIncludedConfirmed: false });
  const r = await run(ctx, ['configure', '--from-run', SRC, '--account', 'personal'], { handler: () => src });
  assert.equal(r.code, 0, r.err);
  const file = accountFile(ctx, 'personal');
  assert.deepEqual(r.json, { configPath: file, reuseSubscriptionFromRunId: SRC, plan: 'max', fableIncludedConfirmed: false, url: `http://127.0.0.1:4320/#managed/${SRC}`, profile: { id: PID, label: 'Personal' } });
  assert.ok(!fs.existsSync(ctx.cfgFile), 'default config untouched');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(cfg, { version: 2, reuseSubscriptionFromRunId: SRC, plan: 'max', workspace: null, identity: IDH, profileId: PID, profileLabel: 'Personal', fableIncludedConfirmed: false, configuredAt: new Date(1_000_000).toISOString() });
  assert.ok(!r.out.includes(IDH) && !r.out.includes('example.com'), 'no hashes or emails printed');
  assert.ok(!JSON.stringify(cfg).includes('example.com'));
  // loadConfig accepts it.
  assert.equal(loadConfig(file).profileId, PID);
  // Refuses overwrite without --replace; refuses a symlinked target.
  const again = await run(ctx, ['configure', '--from-run', SRC, '--account', 'personal'], { handler: () => src });
  assert.equal(again.code, 1); assert.equal(again.calls.length, 0); assert.match(again.err, /--replace/);
  const victim = path.join(ctx.tmp, 'victim.txt'); fs.writeFileSync(victim, 'keep');
  fs.symlinkSync(victim, accountFile(ctx, 'evil'));
  const sym = await run(ctx, ['configure', '--from-run', SRC, '--account', 'evil', '--replace'], { handler: () => src });
  assert.equal(sym.code, 1); assert.match(sym.err, /symlink/); assert.equal(fs.readFileSync(victim, 'utf8'), 'keep');
});

test('configure from a team run with a profile writes v2; without profile writes v1 exactly as before', async () => {
  const ctx = setup();
  const r = await run(ctx, ['configure', '--from-run', SRC, '--account', 'work'], { handler: () => sourceRun({ providerAccount: { plan: 'team', workspace: WS }, profileId: 'default', profileLabel: 'Default' }) });
  assert.equal(r.code, 0, r.err);
  const cfg = JSON.parse(fs.readFileSync(accountFile(ctx, 'work'), 'utf8'));
  assert.deepEqual(cfg, { version: 2, reuseSubscriptionFromRunId: SRC, plan: 'team', workspace: WS, identity: null, profileId: 'default', profileLabel: 'Default', fableIncludedConfirmed: true, configuredAt: new Date(1_000_000).toISOString() });
  assert.deepEqual(r.json.profile, { id: 'default', label: 'Default' });

  const v1 = await run(ctx, ['configure', '--from-run', SRC, '--account', 'legacy'], { handler: () => sourceRun() });
  assert.equal(v1.code, 0, v1.err);
  const c1 = JSON.parse(fs.readFileSync(accountFile(ctx, 'legacy'), 'utf8'));
  assert.deepEqual(Object.keys(c1).sort(), ['configuredAt', 'fableIncludedConfirmed', 'plan', 'reuseSubscriptionFromRunId', 'version', 'workspace']);
  assert.equal(c1.version, 1);
  assert.ok(!('profile' in v1.json));
});

test('configure rejects personal sources without identity or named profile, and bad account names', async () => {
  const bad = [
    sourceRun({ providerAccount: { plan: 'max', workspace: null }, profileId: PID, profileLabel: 'P' }),
    sourceRun({ providerAccount: { plan: 'max', workspace: null, identity: IDH } }),
    sourceRun({ providerAccount: { plan: 'max', workspace: null, identity: IDH }, profileId: 'default', profileLabel: 'Default' }),
    sourceRun({ providerAccount: { plan: 'max', workspace: null, identity: 'XY' }, profileId: PID }),
    sourceRun({ providerAccount: { plan: 'free', workspace: null, identity: IDH }, profileId: PID }),
    sourceRun({ providerAccount: { plan: 'max', workspace: null, identity: IDH }, profileId: PID, includedOnlyConfirmed: false }),
    sourceRun({ providerAccount: { plan: 'team', workspace: WS }, profileId: 'p_bad' }),
  ];
  for (const res of bad) {
    const ctx = setup();
    const r = await run(ctx, ['configure', '--from-run', SRC, '--account', 'personal'], { handler: () => res });
    assert.equal(r.code, 1, JSON.stringify(res.body.run));
    assert.equal(r.out, '');
    assert.ok(!fs.existsSync(accountFile(ctx, 'personal')));
  }
  const ctx = setup();
  const msg = await run(ctx, ['configure', '--from-run', SRC], { handler: () => bad[1] });
  assert.match(msg.err, /named Claude account profile/);
  for (const name of ['Bad', '-x', '', 'a'.repeat(33), '../x', 'a/b', 'a.b']) {
    for (const argv of [['configure', '--from-run', SRC, '--account', name], ['list', '--account', name], ['status', RUN, '--account', name]]) {
      const r = await run(ctx, argv, { handler: () => sourceRun() });
      assert.equal(r.code, 1, `${argv[0]} ${name}`); assert.equal(r.calls.length, 0);
    }
  }
});

test('start --account loads v2 config and appends profileId last; outputs profile', async () => {
  const ctx = setup(); writeAccountCfg(ctx, 'personal');
  writeCfg(ctx); // default config also exists and must not be used
  const resp = { status: 201, body: { id: RUN, title: 'Fix', status: 'planning', agents: [], profileId: PID, profileLabel: 'Personal' } };
  const r = await run(ctx, ['start', '--goal', 'Fix', '--repo', ctx.tmp, '--check', '["node"]', '--account', 'personal'], { handler: () => resp });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(Object.keys(r.calls[0].body), ['title', 'goal', 'path', 'checks', 'leadModel', 'implementorModel', 'reuseSubscriptionFromRunId', 'profileId']);
  assert.equal(r.calls[0].body.profileId, PID);
  assert.equal(r.calls[0].body.leadModel, 'opus');
  assert.deepEqual(r.json, { id: RUN, title: 'Fix', status: 'planning', state: 'working', url: `http://127.0.0.1:4320/#managed/${RUN}`, reuseSubscriptionFromRunId: SRC, profile: { id: PID, label: 'Personal' } });
  assert.ok(!r.out.includes(IDH));
  // Server response without profile fields falls back to the config's profile.
  const f = await run(ctx, ['start', '--goal', 'Fix', '--repo', ctx.tmp, '--check', '["node"]', '--account', 'personal'], { handler: () => createdRun });
  assert.deepEqual(f.json.profile, { id: PID, label: 'Personal' });
  // Missing account config fails closed with no request.
  const m = await run(ctx, ['start', '--goal', 'Fix', '--repo', ctx.tmp, '--check', '["node"]', '--account', 'other'], { handler: () => resp });
  assert.equal(m.code, 1); assert.equal(m.calls.length, 0); assert.match(m.err, /configure --from-run/);
});

test('status/list/message/wait accept --account; status reports profile', async () => {
  const ctx = setup(); writeAccountCfg(ctx, 'personal');
  const pr = baseRun({ profileId: PID, profileLabel: 'Personal', providerAccount: { plan: 'max', workspace: null, identity: IDH, email: 'me@example.com' } });
  const s = await run(ctx, ['status', RUN, '--account', 'personal'], { handler: () => detail(pr) });
  assert.equal(s.code, 0, s.err);
  assert.deepEqual(s.json.profile, { id: PID, label: 'Personal' });
  assert.ok(!s.out.includes(IDH) && !s.out.includes('example.com'));
  const l = await run(ctx, ['list', '--account', 'personal'], { handler: () => ({ status: 200, body: [pr] }) });
  assert.equal(l.code, 0, l.err); assert.deepEqual(l.json[0].profile, { id: PID, label: 'Personal' });
  const m = await run(ctx, ['message', RUN, '--text', 'hi', '--account', 'personal'], { handler: () => ({ status: 200, body: pr }) });
  assert.equal(m.code, 0, m.err); assert.deepEqual(m.calls[0].body, { text: 'hi' });
  const w = await run(ctx, ['wait', RUN, '--account', 'personal'], { handler: () => detail(verifiedDone({ profileId: PID, profileLabel: 'Personal' })) });
  assert.equal(w.code, 0, w.err); assert.deepEqual(w.json.profile, { id: PID, label: 'Personal' });
});

test('loadConfig v2 validation: identity required off-team, named profile required off-team, v1 unchanged', () => {
  const ctx = setup();
  const ok = writeAccountCfg(ctx, 'a');
  assert.equal(loadConfig(ok.file).version, 2);
  const team = writeAccountCfg(ctx, 'b', { plan: 'team', workspace: WS, identity: null, profileId: 'default', profileLabel: 'Default' });
  assert.equal(loadConfig(team.file).plan, 'team');
  const bad = [
    { identity: null },
    { identity: 'zz' },
    { profileId: 'default' },
    { profileId: 'p_xyz' },
    { profileLabel: '' },
    { plan: 'free' },
    { plan: 'team', workspace: null },
    { workspace: 'XYZ' },
    { reuseSubscriptionFromRunId: 'nope' },
    { fableIncludedConfirmed: 'yes' },
    { version: 3 },
  ];
  for (const over of bad) {
    const { file } = writeAccountCfg(ctx, 'c', over);
    assert.throws(() => loadConfig(file), /No valid Workstreams owner config/, JSON.stringify(over));
  }
  // v1 still requires team + workspace.
  writeCfg(ctx);
  assert.equal(loadConfig(ctx.cfgFile).version, 1);
  writeCfg(ctx, { plan: 'max', identity: IDH });
  assert.throws(() => loadConfig(ctx.cfgFile));
});

test('profileOf exposes only id/label', () => {
  assert.equal(profileOf({}), null);
  assert.equal(profileOf({ profileId: 'weird' }), null);
  assert.deepEqual(profileOf({ profileId: 'default' }), { id: 'default', label: 'Default' });
  assert.deepEqual(profileOf({ profileId: PID, profileLabel: 'Work', providerAccount: { identity: IDH } }), { id: PID, label: 'Work' });
  assert.deepEqual(profileOf({ profileId: PID }), { id: PID, label: null });
});

function fakeRequest(respond) {
  const seen = [];
  const request = (opts, cb) => {
    const req = new EventEmitter();
    req.written = '';
    req.write = s => { req.written += s; };
    req.destroy = err => { process.nextTick(() => req.emit('error', err)); };
    req.end = () => { process.nextTick(() => respond(req, opts, cb)); };
    seen.push({ opts, req });
    return req;
  };
  return { request, seen };
}
function reply(cb, status, text) {
  const res = new EventEmitter();
  res.statusCode = status;
  cb(res);
  if (text) res.emit('data', Buffer.from(text));
  res.emit('end');
}

test('makeHttpTransport: loopback host, Host/Origin/Content-Type headers, timeout, no URL option', async () => {
  const { request, seen } = fakeRequest((req, opts, cb) => reply(cb, 200, '{"ok":true}'));
  const t = makeHttpTransport({ port: 4321, request });
  const g = await t({ method: 'GET', path: '/api/managed/runs' });
  assert.deepEqual(g, { status: 200, body: { ok: true } });
  const go = seen[0].opts;
  assert.equal(go.host, '127.0.0.1'); assert.equal(go.port, 4321); assert.equal(go.method, 'GET'); assert.equal(go.path, '/api/managed/runs');
  assert.equal(go.headers.Host, '127.0.0.1:4321');
  assert.ok(!('Origin' in go.headers)); assert.ok(!('Content-Type' in go.headers));
  assert.equal(go.timeout, 10_000);
  await t({ method: 'POST', path: '/api/managed/runs', body: { a: 1 } });
  const po = seen[1].opts;
  assert.equal(po.headers.Host, '127.0.0.1:4321');
  assert.equal(po.headers.Origin, 'http://127.0.0.1:4321');
  assert.equal(po.headers['Content-Type'], 'application/json');
  assert.equal(seen[1].req.written, '{"a":1}');
  await assert.rejects(t({ method: 'GET', path: 'http://evil.example/api' }));
  await assert.rejects(t({ method: 'DELETE', path: '/api/x' }));
  assert.equal(seen.length, 2);
  assert.throws(() => makeHttpTransport({ port: 70000, request }));
});

test('makeHttpTransport: redirects are not followed; errors and timeouts reject', async () => {
  const r = fakeRequest((req, opts, cb) => reply(cb, 302, ''));
  const t = makeHttpTransport({ port: 4320, request: r.request });
  assert.deepEqual(await t({ method: 'GET', path: '/api/managed/runs' }), { status: 302, body: null });
  assert.equal(r.seen.length, 1);
  const e = fakeRequest(req => req.emit('error', new Error('ECONNREFUSED')));
  await assert.rejects(makeHttpTransport({ request: e.request })({ method: 'GET', path: '/api/x' }), /ECONNREFUSED/);
  const to = fakeRequest(req => req.emit('timeout'));
  await assert.rejects(makeHttpTransport({ request: to.request })({ method: 'POST', path: '/api/x', body: {} }), /timed out/);
  const bad = fakeRequest((req, opts, cb) => reply(cb, 200, '<html>'));
  await assert.rejects(makeHttpTransport({ request: bad.request })({ method: 'GET', path: '/api/x' }), /Non-JSON/);

  // A 302 from start is a non-2xx error, reported without retry.
  const ctx = setup(); writeCfg(ctx);
  const s = await run(ctx, ['start', '--goal', 'g', '--repo', ctx.tmp, '--check', '["node"]'], { handler: () => ({ status: 302, body: null }) });
  assert.equal(s.code, 1); assert.equal(s.calls.length, 1); assert.match(s.err, /workstreams list/);
});

test('new check objects retain explicit cwd/host mode and reject unsupported wrappers before POST',async()=>{
  const ctx=setup();writeCfg(ctx);
  const check={command:'bundle',args:['exec','rspec'],cwd:'dire',execution:'host'};
  const info=await run(ctx,['start','--goal','fixture','--repo',ctx.tmp,'--check',JSON.stringify(check)],{handler:req=>({status:201,body:baseRun()})});
  assert.equal(info.code,0,info.err);assert.deepEqual(info.calls[0].body.checks,[check]);
  const rejected=await run(ctx,['start','--goal','fixture','--repo',ctx.tmp,'--check',JSON.stringify(['direnv','exec','.','bundle','exec','rspec'])]);
  assert.equal(rejected.code,1);assert.match(rejected.err,/allowed test command/);assert.deepEqual(rejected.calls,[]);
});
