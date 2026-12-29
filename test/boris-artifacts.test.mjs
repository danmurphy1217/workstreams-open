import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, link, readFile, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ARTIFACT_TYPES, ARTIFACT_UI_CONTRACT, HTML_CSP, artifactHeaders, artifactResponse, createArtifactRegistry,
  fileArtifactStore, memoryArtifactStore, parseRange, sniffArtifact, toListItem, validateArtifactPath,
} from '../artifacts.mjs';

const REV = 'a'.repeat(40);
const REV2 = 'b'.repeat(40);
const RUN = '11111111-2222-3333-4444-555555555555';
const SVG = '<?xml version="1.0"?>\n<!-- diagram -->\n<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>\n';
const HTML = '<!doctype html><html><body><script>document.body.textContent="hi"</script></body></html>';
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom', 'latin1'), Buffer.alloc(4), Buffer.from('isommp41', 'latin1'), Buffer.alloc(2000, 7)]);
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84]), Buffer.from('webm', 'latin1'), Buffer.alloc(500, 1)]);

async function setup(opts = {}) {
  const base = await mkdtemp(path.join(tmpdir(), 'ws-artifacts-'));
  const worktree = path.join(base, 'wt');
  const dir = path.join(base, 'managed', 'artifacts');
  await mkdir(path.join(worktree, 'docs', 'reports'), { recursive: true });
  let t = 1000;
  const registry = createArtifactRegistry({ dir, clock: () => t++, ...opts });
  const put = async (rel, data) => { await mkdir(path.dirname(path.join(worktree, rel)), { recursive: true }); await writeFile(path.join(worktree, rel), data); };
  const ingest = (rel, extra = {}) => registry.ingest({ runId: RUN, revision: REV, worktree, path: rel, ...extra });
  return { base, worktree, dir, registry, put, ingest, cleanup: () => rm(base, { recursive: true, force: true }) };
}

async function drain(stream) {
  const parts = [];
  for await (const c of stream) parts.push(c);
  return Buffer.concat(parts);
}

test('path validation rejects escapes, absolute, hidden, secret and disallowed types', () => {
  assert.equal(validateArtifactPath('docs/report.md').type, 'md');
  assert.equal(validateArtifactPath('out/demo.WEBM').type, 'webm');
  for (const bad of ['/etc/passwd.md', '../x.md', 'a/../b.md', './a.md', 'a//b.md', 'a\\b.md', '.git/x.md', 'docs/.env.md',
    '.hidden/r.md', 'C:/x.md', '~/x.md', 'secrets/r.md', 'id_rsa.md', 'credentials.html', 'a\0.md', 'r.js', 'r.exe', 'r.png',
    'r', '', 'r.md/']) {
    assert.throws(() => validateArtifactPath(bad), Error, bad);
  }
});

test('magic-byte sniff must agree with the extension', () => {
  assert.equal(sniffArtifact('svg', Buffer.from(SVG)).activeContent, false);
  assert.equal(sniffArtifact('html', Buffer.from(HTML)).activeContent, true);
  sniffArtifact('mp4', MP4);
  sniffArtifact('webm', WEBM);
  sniffArtifact('md', Buffer.from('# Report\n\nok'));
  assert.throws(() => sniffArtifact('mp4', WEBM));
  assert.throws(() => sniffArtifact('webm', MP4));
  assert.throws(() => sniffArtifact('svg', Buffer.from('<html><svg></svg></html>')));
  assert.throws(() => sniffArtifact('svg', Buffer.from('<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY x "y">]><svg>&x;</svg>')));
  assert.throws(() => sniffArtifact('html', Buffer.from('just text')));
  assert.throws(() => sniffArtifact('md', Buffer.from('<!doctype html><html></html>')));
  assert.throws(() => sniffArtifact('md', Buffer.from([0xff, 0xfe, 0x00])));
  assert.throws(() => sniffArtifact('md', Buffer.from('key -----BEGIN RSA PRIVATE KEY----- x')), /credential/);
  assert.throws(() => sniffArtifact('md', Buffer.alloc(0)));
});

test('ingest copies into managed dir, links run+revision, dedupes idempotently', async () => {
  const s = await setup();
  try {
    await s.put('docs/reports/summary.md', '# Summary\n\nAll good.\n');
    const first = await s.ingest('docs/reports/summary.md', { title: 'Run\nsummary', producer: 'implementor-1' });
    assert.equal(first.created, true);
    const a = first.artifact;
    assert.equal(a.runId, RUN);
    assert.equal(a.revision, REV);
    assert.equal(a.type, 'md');
    assert.equal(a.kind, 'report');
    assert.equal(a.title, 'Run summary');
    assert.equal(a.producer, 'implementor-1');
    assert.match(a.sha256, /^[0-9a-f]{64}$/);
    const stored = await readFile(path.join(s.dir, 'blobs', a.sha256), 'utf8');
    assert.equal(stored, '# Summary\n\nAll good.\n');

    const again = await s.ingest('docs/reports/summary.md');
    assert.equal(again.created, false);
    assert.equal(again.artifact.id, a.id);
    assert.equal(s.registry.list({ runId: RUN }).length, 1);

    // same content, different revision -> new record, shared blob
    const other = await s.registry.ingest({ runId: RUN, revision: REV2, worktree: s.worktree, path: 'docs/reports/summary.md' });
    assert.equal(other.created, true);
    assert.notEqual(other.artifact.id, a.id);
    assert.equal(other.artifact.sha256, a.sha256);
    assert.equal(s.registry.list({ runId: RUN, revision: REV2 }).length, 1);

    // changed content at same path -> new record
    await s.put('docs/reports/summary.md', '# Summary v2\n');
    const changed = await s.ingest('docs/reports/summary.md');
    assert.equal(changed.created, true);
    assert.equal(s.registry.list({ runId: RUN }).length, 3);

    // removing one record keeps the shared blob for the other
    assert.equal(await s.registry.remove(a.id), true);
    assert.equal(await s.registry.verify(other.artifact.id), true);
    assert.equal(await s.registry.remove(a.id), false);
  } finally { await s.cleanup(); }
});

test('ingest rejects symlinks, escapes, hard links, wrong magic and bad ids', async () => {
  const s = await setup();
  try {
    await writeFile(path.join(s.base, 'outside.md'), '# outside secret\n');
    await symlink(path.join(s.base, 'outside.md'), path.join(s.worktree, 'link.md'));
    await assert.rejects(s.ingest('link.md'), /symbolic/);
    await symlink(s.base, path.join(s.worktree, 'up'));
    await assert.rejects(s.ingest('up/outside.md'), /symbolic/);
    await link(path.join(s.base, 'outside.md'), path.join(s.worktree, 'hard.md'));
    await assert.rejects(s.ingest('hard.md'), /hard link/);
    await assert.rejects(s.ingest('../outside.md'), /segments/);
    await assert.rejects(s.ingest(path.join(s.base, 'outside.md')), /relative/);
    await assert.rejects(s.ingest('missing.md'), /not found/);
    await mkdir(path.join(s.worktree, 'dir.md'));
    await assert.rejects(s.ingest('dir.md'), /regular file/);
    await s.put('fake.mp4', '# not a video');
    await assert.rejects(s.ingest('fake.mp4'), /ftyp/);
    await s.put('fake.svg', '<script>alert(1)</script>');
    await assert.rejects(s.ingest('fake.svg'), /svg/i);
    await s.put('ok.md', '# ok');
    await assert.rejects(s.registry.ingest({ runId: '../x', revision: REV, worktree: s.worktree, path: 'ok.md' }), /run id/);
    await assert.rejects(s.registry.ingest({ runId: RUN, revision: 'HEAD', worktree: s.worktree, path: 'ok.md' }), /revision/);
    await assert.rejects(s.registry.ingest({ runId: RUN, revision: REV, worktree: 'wt', path: 'ok.md' }), /absolute/);
    assert.equal(s.registry.list().length, 0);
    // no temp files left behind after rejections
    assert.deepEqual(await (await import('node:fs/promises')).readdir(path.join(s.dir, 'tmp')), []);
  } finally { await s.cleanup(); }
});

test('managed directory inside the worktree is refused', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'ws-artifacts-'));
  try {
    const worktree = path.join(base, 'wt');
    await mkdir(worktree);
    await writeFile(path.join(worktree, 'r.md'), '# r');
    const registry = createArtifactRegistry({ dir: path.join(worktree, 'artifacts-store') });
    await assert.rejects(registry.ingest({ runId: RUN, revision: REV, worktree, path: 'r.md' }), /outside the worktree/);
  } finally { await rm(base, { recursive: true, force: true }); }
});

test('optional revision verifier must confirm the exact revision', async () => {
  const s = await setup({ verifyRevision: async ({ revision }) => revision === REV });
  try {
    await s.put('r.md', '# r');
    assert.equal((await s.ingest('r.md')).created, true);
    await assert.rejects(s.registry.ingest({ runId: RUN, revision: REV2, worktree: s.worktree, path: 'r.md' }), /stated revision/);
  } finally { await s.cleanup(); }
});

test('per-type size, per-run count and byte limits', async () => {
  const s = await setup({ limits: { maxPerRun: 2, maxBytesPerRun: 5000, typeBytes: { md: 100 } } });
  try {
    await s.put('big.md', '#'.repeat(101));
    await assert.rejects(s.ingest('big.md'), /size limit/);
    await s.put('a.md', '# a');
    await s.put('v.mp4', MP4);
    await s.put('w.webm', WEBM);
    await s.ingest('a.md');
    await s.ingest('w.webm');
    await assert.rejects(s.ingest('v.mp4'), /maximum of 2/);
    // dedupe still works at the limit
    assert.equal((await s.ingest('a.md')).created, false);
    assert.throws(() => createArtifactRegistry({ dir: s.dir, limits: { typeBytes: { mp4: 2 ** 40 } } }));
  } finally { await s.cleanup(); }
  const t = await setup({ limits: { maxBytesPerRun: 2100 } });
  try {
    await t.put('v.mp4', MP4);
    await t.put('w.webm', WEBM);
    await t.ingest('v.mp4');
    await assert.rejects(t.ingest('w.webm'), /storage limit/);
  } finally { await t.cleanup(); }
});

test('concurrent ingests of the same file produce one record', async () => {
  const s = await setup();
  try {
    await s.put('d.svg', SVG);
    const results = await Promise.all([s.ingest('d.svg'), s.ingest('d.svg'), s.ingest('d.svg')]);
    assert.equal(results.filter(r => r.created).length, 1);
    assert.equal(new Set(results.map(r => r.artifact.id)).size, 1);
    assert.equal(s.registry.list().length, 1);
  } finally { await s.cleanup(); }
});

test('CAS stores: memory and durable file index survive reopen', async () => {
  const mem = memoryArtifactStore();
  const rec = { id: 'c'.repeat(32), version: 1, runId: RUN, revision: REV, sha256: 'd'.repeat(64), type: 'md', bytes: 3, path: 'r.md', title: 'r', createdAt: 1 };
  assert.equal(mem.saveArtifact(rec, 0), true);
  assert.equal(mem.saveArtifact(rec, 0), false);
  assert.equal(mem.saveArtifact({ ...rec, version: 2 }, 1), true);
  assert.throws(() => mem.saveArtifact({ ...rec, version: 5 }, 1));
  assert.equal(mem.deleteArtifact(rec.id, 1), false);
  assert.equal(mem.deleteArtifact(rec.id, 2), true);

  const base = await mkdtemp(path.join(tmpdir(), 'ws-artifacts-'));
  try {
    const file = path.join(base, 'state', 'artifacts.json');
    const store = fileArtifactStore(file);
    const worktree = path.join(base, 'wt');
    await mkdir(worktree);
    await writeFile(path.join(worktree, 'r.html'), HTML);
    const reg = createArtifactRegistry({ dir: path.join(base, 'artifacts'), store });
    const { artifact } = await reg.ingest({ runId: RUN, revision: REV, worktree, path: 'r.html' });
    const reopened = createArtifactRegistry({ dir: path.join(base, 'artifacts'), store: fileArtifactStore(file) });
    assert.deepEqual(reopened.get(artifact.id), artifact);
    assert.equal(await reopened.verify(artifact.id), true);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).format, 'workstreams-artifacts/1');
    assert.equal(fileArtifactStore(file).saveArtifact(artifact, 0), false);
  } finally { await rm(base, { recursive: true, force: true }); }
});

test('serving headers: sandboxed html, svg, nosniff, no-store, attachment download', () => {
  const html = { type: 'html', bytes: 10, path: 'out/Demo page.html' };
  const h = artifactHeaders(html);
  assert.equal(h['X-Content-Type-Options'], 'nosniff');
  assert.equal(h['Cache-Control'], 'no-store');
  assert.equal(h['Content-Type'], 'text/html; charset=utf-8');
  const csp = h['Content-Security-Policy'];
  assert.equal(csp, HTML_CSP);
  assert.match(csp, /^sandbox allow-scripts;/);
  assert.doesNotMatch(csp, /allow-same-origin|allow-top-navigation|allow-popups|allow-forms/);
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /connect-src 'none'/);
  assert.doesNotMatch(csp, /https?:|\*/);

  const svg = artifactHeaders({ type: 'svg', bytes: 5, path: 'd.svg' });
  assert.equal(svg['Content-Type'], 'image/svg+xml');
  assert.match(svg['Content-Security-Policy'], /^sandbox;/);
  assert.doesNotMatch(svg['Content-Security-Policy'], /script-src|allow-scripts/);

  const md = artifactHeaders({ type: 'md', bytes: 5, path: 'r.md' });
  assert.equal(md['Content-Type'], 'text/plain; charset=utf-8');

  const dl = artifactHeaders(html, { download: true });
  assert.equal(dl['Content-Type'], 'application/octet-stream');
  assert.equal(dl['Content-Disposition'], `attachment; filename="Demo_page.html"; filename*=UTF-8''Demo%20page.html`);
  assert.match(dl['Content-Security-Policy'], /sandbox/);
  assert.equal(dl['X-Content-Type-Options'], 'nosniff');
  assert.equal(dl['Cache-Control'], 'no-store');
});

test('range helper for video', () => {
  assert.deepEqual(parseRange('bytes=0-9', 100), { start: 0, end: 9 });
  assert.deepEqual(parseRange('bytes=90-', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=50-500', 100), { start: 50, end: 99 });
  assert.equal(parseRange('bytes=100-', 100), 'unsatisfiable');
  assert.equal(parseRange('bytes=-0', 100), 'unsatisfiable');
  assert.equal(parseRange('bytes=0-1,5-6', 100), null);
  assert.equal(parseRange('items=0-1', 100), null);
  assert.equal(parseRange('bytes=9-1', 100), null);
  assert.equal(parseRange(undefined, 100), null);

  const video = { type: 'mp4', bytes: 100, path: 'v.mp4' };
  const partial = artifactResponse(video, { range: 'bytes=10-19' });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers['Content-Range'], 'bytes 10-19/100');
  assert.equal(partial.headers['Content-Length'], '10');
  assert.equal(partial.headers['Accept-Ranges'], 'bytes');
  const bad = artifactResponse(video, { range: 'bytes=200-' });
  assert.equal(bad.status, 416);
  assert.equal(bad.headers['Content-Range'], 'bytes */100');
  const whole = artifactResponse({ type: 'md', bytes: 100, path: 'r.md' }, { range: 'bytes=0-1' });
  assert.equal(whole.status, 200);
  assert.equal(whole.headers['Content-Length'], '100');
});

test('registry.open streams stored bytes with range and detects damage', async () => {
  const s = await setup();
  try {
    await s.put('demo/clip.mp4', MP4);
    const { artifact } = await s.ingest('demo/clip.mp4');
    const full = await s.registry.open(artifact.id);
    assert.equal(full.status, 200);
    assert.deepEqual(await drain(full.stream()), MP4);
    const part = await s.registry.open(artifact.id, { range: 'bytes=4-11' });
    assert.equal(part.status, 206);
    assert.equal((await drain(part.stream())).toString('latin1'), 'ftypisom');
    const none = await s.registry.open(artifact.id, { range: 'bytes=99999-' });
    assert.equal(none.status, 416);
    assert.equal(none.stream(), null);
    assert.equal(await s.registry.open('f'.repeat(32)), null);
    assert.equal(await s.registry.open('../../etc'), null);
    await writeFile(path.join(s.dir, 'blobs', artifact.sha256), 'tampered');
    await assert.rejects(s.registry.open(artifact.id), /damaged/);
    assert.equal(await s.registry.verify(artifact.id), false);
  } finally { await s.cleanup(); }
});

test('UI list item contract uses sandboxed previews', async () => {
  const s = await setup();
  try {
    await s.put('a.html', HTML);
    await s.put('b.svg', SVG);
    await s.put('c.webm', WEBM);
    await s.put('d.md', '# d');
    for (const f of ['a.html', 'b.svg', 'c.webm', 'd.md']) await s.ingest(f);
    const items = s.registry.list({ runId: RUN }).map(r => toListItem(r, { baseUrl: '/api/managed' }));
    assert.deepEqual(items.map(i => i.preview.element), ['iframe', 'img', 'video', 'pre']);
    const [html, , video, md] = items;
    assert.equal(html.preview.attrs.sandbox, 'allow-scripts');
    assert.equal(html.activeContent, true);
    assert.equal(html.shortRevision, REV.slice(0, 12));
    assert.equal(html.downloadUrl, `/api/managed/artifacts/${html.id}?download=1`);
    assert.equal(video.preview.attrs.autoplay, undefined);
    assert.equal(md.preview.render.as, 'textContent');
    for (const k of Object.keys(ARTIFACT_UI_CONTRACT.listItem)) assert.ok(k in html, k);
    assert.ok(ARTIFACT_UI_CONTRACT.preview.html.includes('never add allow-same-origin'));
  } finally { await s.cleanup(); }
});

test('module is dependency-free and has no network capability', () => {
  const src = readFileSync(fileURLToPath(new URL('../artifacts.mjs', import.meta.url)), 'utf8');
  const imports = [...src.matchAll(/from '([^']+)'/g)].map(m => m[1]);
  assert.ok(imports.length > 0);
  for (const i of imports) assert.match(i, /^node:(crypto|fs|fs\/promises|path)$/);
  assert.doesNotMatch(src, /\bfetch\(|node:(https?|net|tls|dgram|child_process)/);
  assert.deepEqual(Object.keys(ARTIFACT_TYPES).sort(), ['html', 'md', 'mp4', 'svg', 'webm']);
});
