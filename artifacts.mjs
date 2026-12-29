// Revision-linked explanatory artifacts (Boris point 11 / track F).
// Dependency-free core: node: builtins only. This module never opens network
// connections: artifacts are copied from an implementor worktree into a local
// managed directory and served back only through the local server, with
// headers that keep agent-written HTML/SVG in an opaque sandbox origin.
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants as FS, createReadStream, existsSync, fsyncSync, mkdirSync,
  openSync, readFileSync, renameSync, writeFileSync,
} from 'node:fs';
import { lstat, mkdir, open, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';

const KB = 1024, MB = 1024 * KB, GB = 1024 * MB;
const HARD_TYPE_CAP = 1 * GB;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const REVISION = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ARTIFACT_ID = /^[0-9a-f]{32}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const SECRETISH = /secret|credential|passwd|password|private[-_.]?key|id_(?:rsa|dsa|ecdsa|ed25519)|\.pem$|\.p12$|\.pfx$|\.key$/i;
const SECRET_CONTENT = new RegExp([
  '-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----',
  '\\bAKIA[0-9A-Z]{16}\\b',
  '\\bsk-ant-[A-Za-z0-9_-]{16,}',
  '\\bsk-[A-Za-z0-9]{32,}',
  '\\bgh[pousr]_[A-Za-z0-9]{30,}',
  '\\bgithub_pat_[A-Za-z0-9_]{30,}',
  '\\bxox[abprs]-[A-Za-z0-9-]{10,}',
].join('|'));
const STORE_FORMAT = 'workstreams-artifacts/1';

/** Allowlisted artifact types. Extension AND content sniff must agree. */
export const ARTIFACT_TYPES = Object.freeze({
  md: Object.freeze({ kind: 'report', mime: 'text/markdown; charset=utf-8', extensions: ['.md', '.markdown'], maxBytes: 2 * MB, text: true }),
  svg: Object.freeze({ kind: 'diagram', mime: 'image/svg+xml', extensions: ['.svg'], maxBytes: 5 * MB, text: true }),
  html: Object.freeze({ kind: 'interactive', mime: 'text/html; charset=utf-8', extensions: ['.html', '.htm'], maxBytes: 10 * MB, text: true }),
  mp4: Object.freeze({ kind: 'video', mime: 'video/mp4', extensions: ['.mp4'], maxBytes: 250 * MB, text: false }),
  webm: Object.freeze({ kind: 'video', mime: 'video/webm', extensions: ['.webm'], maxBytes: 250 * MB, text: false }),
});

export const DEFAULT_ARTIFACT_LIMITS = Object.freeze({
  maxPerRun: 50,
  maxBytesPerRun: 1 * GB,
  maxArtifacts: 5000,
});

export function typeForExtension(ext) {
  const e = String(ext).toLowerCase();
  for (const [type, spec] of Object.entries(ARTIFACT_TYPES)) if (spec.extensions.includes(e)) return type;
  return null;
}

/**
 * Validate a worktree-relative artifact path. Rejects absolute, drive, home,
 * backslash, control-character, empty, '.', '..', hidden (dot) and
 * secret-looking segments, and any extension outside the allowlist.
 */
export function validateArtifactPath(rel) {
  if (typeof rel !== 'string' || !rel || rel.length > 1024) throw Error('Invalid artifact path.');
  if (/[\x00-\x1f\x7f\\]/.test(rel)) throw Error('Artifact path contains forbidden characters.');
  if (rel.startsWith('/') || rel.startsWith('~') || /^[A-Za-z]:/.test(rel) || path.isAbsolute(rel)) {
    throw Error('Artifact path must be relative to the worktree.');
  }
  const segments = rel.split('/');
  if (segments.length > 32) throw Error('Artifact path is too deep.');
  for (const s of segments) {
    if (!s || s === '.' || s === '..') throw Error('Artifact path must not contain empty, "." or ".." segments.');
    if (s.startsWith('.')) throw Error('Artifact path must not include hidden files or directories.');
    if (s.length > 255) throw Error('Artifact path segment is too long.');
    if (SECRETISH.test(s)) throw Error('Artifact path looks like a secret or credential file.');
  }
  const ext = path.posix.extname(segments.at(-1)).toLowerCase();
  const type = typeForExtension(ext);
  if (!type) throw Error('Artifact type is not allowed. Allowed: .md, .svg, .html, .mp4, .webm.');
  return { path: segments.join('/'), segments, type, ext };
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

function decodeText(buf) {
  let text;
  try { text = utf8.decode(buf); } catch { throw Error('Artifact text is not valid UTF-8.'); }
  if (text.includes('\0')) throw Error('Artifact text contains NUL bytes.');
  if (SECRET_CONTENT.test(text)) throw Error('Artifact appears to contain a credential; it was not stored.');
  return text.replace(/^﻿/, '');
}

function svgRootOk(text) {
  if (/<!ENTITY/i.test(text)) return false; // no entity expansion / external entities
  let s = text;
  for (let guard = 0; guard < 64; guard++) {
    s = s.trimStart();
    if (s.startsWith('<?xml')) { const i = s.indexOf('?>'); if (i < 0) return false; s = s.slice(i + 2); continue; }
    if (s.startsWith('<!--')) { const i = s.indexOf('-->'); if (i < 0) return false; s = s.slice(i + 3); continue; }
    if (/^<!DOCTYPE\s+svg\b/i.test(s)) { if (/^<!DOCTYPE[^>]*\[/i.test(s)) return false; const i = s.indexOf('>'); s = s.slice(i + 1); continue; }
    return /^<svg[\s>/]/.test(s);
  }
  return false;
}

const HTML_START = /^<(?:!doctype\s+html\b|html\b|head\b|body\b|!--|meta\b|title\b|style\b|script\b|link\b|main\b|div\b|section\b|article\b|h[1-6]\b|p\b|canvas\b)/i;
const ACTIVE = /<script\b|\son[a-z]+\s*=|javascript:|<foreignObject\b|<iframe\b|<object\b|<embed\b/i;

/**
 * Magic-byte / structural sniff. `bytes` is the whole file for text types and
 * at least the first 4 KiB for video. Throws when content does not match `type`.
 * Returns { activeContent } (true when HTML/SVG carries scripts or handlers;
 * they still only ever run inside the opaque sandbox).
 */
export function sniffArtifact(type, bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? []);
  if (!buf.length) throw Error('Artifact is empty.');
  switch (type) {
    case 'md': {
      const text = decodeText(buf);
      if (/^\s*<(?:!doctype\s+html\b|html\b)/i.test(text)) throw Error('Markdown artifact is actually HTML.');
      return { activeContent: false };
    }
    case 'svg': {
      const text = decodeText(buf);
      if (!svgRootOk(text)) throw Error('SVG artifact does not have an <svg> root element.');
      return { activeContent: ACTIVE.test(text) };
    }
    case 'html': {
      const text = decodeText(buf).trimStart();
      if (!HTML_START.test(text)) throw Error('HTML artifact does not look like an HTML document.');
      return { activeContent: ACTIVE.test(text) };
    }
    case 'mp4': {
      if (buf.length < 12 || buf.toString('latin1', 4, 8) !== 'ftyp' || !/^[ -~]{4}$/.test(buf.toString('latin1', 8, 12))) {
        throw Error('MP4 artifact does not start with an ftyp box.');
      }
      return { activeContent: false };
    }
    case 'webm': {
      if (buf.length < 8 || buf.readUInt32BE(0) !== 0x1a45dfa3 || !buf.subarray(0, 256).toString('latin1').includes('webm')) {
        throw Error('WebM artifact does not have a WebM EBML header.');
      }
      return { activeContent: false };
    }
    default:
      throw Error('Artifact type is not allowed.');
  }
}

const isInside = (child, root) => child.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

function checkRecord(r) {
  if (!r || typeof r !== 'object' || !ARTIFACT_ID.test(r.id) || !Number.isSafeInteger(r.version) || r.version < 1 ||
      !RUN_ID.test(r.runId) || !REVISION.test(r.revision) || !SHA256.test(r.sha256) || !ARTIFACT_TYPES[r.type] ||
      !Number.isSafeInteger(r.bytes) || r.bytes < 1) throw Error('Invalid artifact record.');
}

/** In-memory index with the same compare-and-swap contract as the durable store. */
export function memoryArtifactStore() {
  const rows = new Map();
  return {
    loadArtifacts: () => [...rows.values()].map(r => JSON.parse(r)),
    saveArtifact(record, expectedVersion) {
      checkRecord(record);
      if (record.version !== expectedVersion + 1) throw Error('Invalid artifact version.');
      const prior = rows.has(record.id) ? JSON.parse(rows.get(record.id)).version : 0;
      if (prior !== expectedVersion) return false;
      rows.set(record.id, JSON.stringify(record));
      return true;
    },
    deleteArtifact(id, expectedVersion) {
      if (!rows.has(id)) return false;
      if (expectedVersion != null && JSON.parse(rows.get(id)).version !== expectedVersion) return false;
      return rows.delete(id);
    },
  };
}

/**
 * Durable JSON index (atomic temp-file + fsync + rename) with the CAS contract:
 *   loadArtifacts() -> record[]
 *   saveArtifact(record, expectedVersion) -> boolean  (record.version must be expectedVersion + 1)
 *   deleteArtifact(id, expectedVersion?) -> boolean
 * A SQLite-backed store can implement the same three methods.
 */
export function fileArtifactStore(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw Error('Artifact index path must be absolute.');
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const rows = new Map();
  if (existsSync(file)) {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (!data || data.format !== STORE_FORMAT || !Array.isArray(data.artifacts)) throw Error('Unrecognised artifact index.');
    for (const r of data.artifacts) { checkRecord(r); rows.set(r.id, JSON.stringify(r)); }
  }
  const persist = () => {
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      writeFileSync(fd, JSON.stringify({ format: STORE_FORMAT, artifacts: [...rows.values()].map(r => JSON.parse(r)) }));
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(tmp, file);
  };
  return {
    loadArtifacts: () => [...rows.values()].map(r => JSON.parse(r)),
    saveArtifact(record, expectedVersion) {
      checkRecord(record);
      if (record.version !== expectedVersion + 1) throw Error('Invalid artifact version.');
      const before = rows.get(record.id);
      const prior = before ? JSON.parse(before).version : 0;
      if (prior !== expectedVersion) return false;
      rows.set(record.id, JSON.stringify(record));
      try { persist(); } catch (e) { if (before) rows.set(record.id, before); else rows.delete(record.id); throw e; }
      return true;
    },
    deleteArtifact(id, expectedVersion) {
      const before = rows.get(id);
      if (!before) return false;
      if (expectedVersion != null && JSON.parse(before).version !== expectedVersion) return false;
      rows.delete(id);
      try { persist(); } catch (e) { rows.set(id, before); throw e; }
      return true;
    },
  };
}

function cleanTitle(value, fallback) {
  if (value == null || value === '') return fallback;
  if (typeof value !== 'string') throw Error('Invalid artifact title.');
  const t = value.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t || t.length > 200) throw Error('Artifact title must be 1 to 200 characters.');
  return t;
}

function resolveLimits(limits = {}) {
  if (!limits || typeof limits !== 'object') throw Error('Invalid artifact limits.');
  const out = { ...DEFAULT_ARTIFACT_LIMITS, typeBytes: {} };
  for (const k of Object.keys(DEFAULT_ARTIFACT_LIMITS)) {
    if (limits[k] != null) {
      if (!Number.isSafeInteger(limits[k]) || limits[k] < 1) throw Error(`Invalid artifact limit ${k}.`);
      out[k] = limits[k];
    }
  }
  for (const [type, spec] of Object.entries(ARTIFACT_TYPES)) {
    const v = limits.typeBytes?.[type];
    if (v != null && (!Number.isSafeInteger(v) || v < 1 || v > HARD_TYPE_CAP)) throw Error(`Invalid size limit for ${type}.`);
    out.typeBytes[type] = v ?? spec.maxBytes;
  }
  return out;
}

/**
 * Artifact registry.
 * @param dir             absolute managed artifact directory (blobs/ + tmp/ created 0700); must not be inside a worktree
 * @param store           CAS index store (memoryArtifactStore / fileArtifactStore / SQLite equivalent)
 * @param clock           () => ms
 * @param limits          { maxPerRun, maxBytesPerRun, maxArtifacts, typeBytes: { md, svg, html, mp4, webm } }
 * @param verifyRevision  optional async ({ worktree, revision }) => boolean; e.g. git rev-parse HEAD check
 */
export function createArtifactRegistry({ dir, store = memoryArtifactStore(), clock = Date.now, limits, verifyRevision } = {}) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw Error('Artifact directory must be an absolute path.');
  const lim = resolveLimits(limits);
  const blobDir = path.join(dir, 'blobs'), tmpDir = path.join(dir, 'tmp');
  let ready;
  const prepare = () => (ready ??= (async () => {
    await mkdir(blobDir, { recursive: true, mode: 0o700 });
    await mkdir(tmpDir, { recursive: true, mode: 0o700 });
    return realpath(dir);
  })().catch(e => { ready = undefined; throw e; }));
  const blobPath = sha => path.join(blobDir, sha);

  async function ingestNow(input) {
    if (!input || typeof input !== 'object') throw Error('Invalid artifact.');
    const { runId, revision, worktree } = input;
    if (typeof runId !== 'string' || !RUN_ID.test(runId)) throw Error('Invalid run id.');
    if (typeof revision !== 'string' || !REVISION.test(revision)) throw Error('Artifact revision must be a full commit hash.');
    if (typeof worktree !== 'string' || !path.isAbsolute(worktree)) throw Error('Worktree must be an absolute path.');
    const p = validateArtifactPath(input.path);
    const title = cleanTitle(input.title, p.segments.at(-1));
    const maxBytes = lim.typeBytes[p.type];
    const dirReal = await prepare();

    let root;
    try { root = await realpath(worktree); } catch { throw Error('Worktree not found.'); }
    if (!(await lstat(root)).isDirectory()) throw Error('Worktree must be a directory.');
    if (dirReal === root || isInside(dirReal, root)) throw Error('Artifact directory must be outside the worktree.');
    if (verifyRevision && (await verifyRevision({ worktree: root, revision })) !== true) {
      throw Error('Worktree is not at the stated revision.');
    }

    // Walk every component with lstat: no symlinks anywhere below the worktree root.
    let cur = root, leaf;
    for (let i = 0; i < p.segments.length; i++) {
      cur = path.join(cur, p.segments[i]);
      let st;
      try { st = await lstat(cur); } catch { throw Error('Artifact not found.'); }
      if (st.isSymbolicLink()) throw Error('Artifact path must not contain symbolic links.');
      if (i < p.segments.length - 1 && !st.isDirectory()) throw Error('Artifact not found.');
      if (i === p.segments.length - 1) {
        if (!st.isFile()) throw Error('Artifact must be a regular file.');
        leaf = st;
      }
    }
    const real = await realpath(cur);
    if (!isInside(real, root)) throw Error('Artifact path escapes the worktree.');
    if (leaf.nlink > 1) throw Error('Artifact must not be a hard link.');
    if (leaf.size < 1) throw Error('Artifact is empty.');
    if (leaf.size > maxBytes) throw Error(`Artifact exceeds the ${p.type} size limit of ${maxBytes} bytes.`);

    // Stream-copy into the managed tmp dir while hashing; O_NOFOLLOW + inode check against swaps.
    const tmp = path.join(tmpDir, randomUUID());
    const hash = createHash('sha256');
    const parts = [];
    let head = Buffer.alloc(0), total = 0;
    const src = await open(cur, FS.O_RDONLY | (FS.O_NOFOLLOW ?? 0));
    let out;
    try {
      const fst = await src.stat();
      if (!fst.isFile() || fst.ino !== leaf.ino || fst.dev !== leaf.dev) throw Error('Artifact changed while being read.');
      out = await open(tmp, 'wx', 0o600);
      const chunk = Buffer.allocUnsafe(1 * MB);
      for (;;) {
        const { bytesRead } = await src.read(chunk, 0, chunk.length, null);
        if (!bytesRead) break;
        total += bytesRead;
        if (total > maxBytes) throw Error(`Artifact exceeds the ${p.type} size limit of ${maxBytes} bytes.`);
        const piece = chunk.subarray(0, bytesRead);
        hash.update(piece);
        await out.write(piece, 0, bytesRead);
        if (ARTIFACT_TYPES[p.type].text) parts.push(Buffer.from(piece));
        else if (head.length < 4096) head = Buffer.concat([head, piece.subarray(0, 4096 - head.length)]);
      }
      await out.sync();
    } catch (e) {
      await out?.close().catch(() => {}); out = null;
      await rm(tmp, { force: true });
      throw e;
    } finally {
      await src.close().catch(() => {});
      await out?.close().catch(() => {});
    }

    try {
      const sniff = sniffArtifact(p.type, ARTIFACT_TYPES[p.type].text ? Buffer.concat(parts) : head);
      const sha256 = hash.digest('hex');
      const id = createHash('sha256').update([runId, revision, p.path, sha256].join('\0')).digest('hex').slice(0, 32);
      const all = store.loadArtifacts();
      const existing = all.find(r => r.id === id);
      if (existing) { await rm(tmp, { force: true }); return { artifact: existing, created: false }; }
      const mine = all.filter(r => r.runId === runId);
      if (mine.length >= lim.maxPerRun) throw Error(`Run already has the maximum of ${lim.maxPerRun} artifacts.`);
      if (mine.reduce((n, r) => n + r.bytes, 0) + total > lim.maxBytesPerRun) throw Error('Run artifact storage limit reached.');
      if (all.length >= lim.maxArtifacts) throw Error('Artifact storage limit reached.');

      const blob = blobPath(sha256);
      const have = await lstat(blob).catch(() => null);
      if (have && have.isFile() && have.size === total) await rm(tmp, { force: true });
      else await rename(tmp, blob);

      const spec = ARTIFACT_TYPES[p.type];
      const record = {
        id, version: 1, runId, revision, path: p.path, title, type: p.type, kind: spec.kind, mime: spec.mime,
        bytes: total, sha256, activeContent: sniff.activeContent, createdAt: clock(),
      };
      if (typeof input.producer === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(input.producer)) record.producer = input.producer;
      if (!store.saveArtifact(record, 0)) {
        const raced = store.loadArtifacts().find(r => r.id === id);
        if (raced) return { artifact: raced, created: false };
        throw Error('Artifact index changed; try again.');
      }
      return { artifact: record, created: true };
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
  }

  // Ingests are serialised so count/byte limits and dedupe are exact.
  let tail = Promise.resolve();
  const ingest = input => {
    const run = tail.then(() => ingestNow(input));
    tail = run.catch(() => {});
    return run;
  };

  const get = id => (typeof id === 'string' && ARTIFACT_ID.test(id) ? store.loadArtifacts().find(r => r.id === id) ?? null : null);

  const list = ({ runId, revision } = {}) => store.loadArtifacts()
    .filter(r => (runId == null || r.runId === runId) && (revision == null || r.revision === revision))
    .sort((a, b) => a.createdAt - b.createdAt || a.path.localeCompare(b.path) || a.id.localeCompare(b.id));

  async function remove(id) {
    const rec = get(id);
    if (!rec) return false;
    if (!store.deleteArtifact(id, rec.version)) return false;
    if (!store.loadArtifacts().some(r => r.sha256 === rec.sha256)) await rm(blobPath(rec.sha256), { force: true });
    return true;
  }

  /**
   * Prepare a safe response. Returns null when unknown, else
   * { status, headers, record, stream(): ReadStream|null } ; status 200, 206 or 416.
   */
  async function openArtifact(id, { download = false, range } = {}) {
    const rec = get(id);
    if (!rec) return null;
    await prepare();
    const blob = blobPath(rec.sha256);
    const st = await lstat(blob).catch(() => null);
    if (!st || !st.isFile() || st.size !== rec.bytes) throw Error('Artifact storage is damaged.');
    const resp = artifactResponse(rec, { download, range });
    return {
      ...resp, record: rec,
      stream: () => (resp.status === 416 ? null : createReadStream(blob, { start: resp.start, end: resp.end })),
    };
  }

  /** Re-hash a stored blob; true when it still matches the index. */
  async function verify(id) {
    const rec = get(id);
    if (!rec) return false;
    const h = createHash('sha256');
    try {
      for await (const c of createReadStream(blobPath(rec.sha256))) h.update(c);
    } catch { return false; }
    return h.digest('hex') === rec.sha256;
  }

  return { ingest, get, list, remove, open: openArtifact, verify, limits: lim, dir };
}

/**
 * Parse a single-range `Range: bytes=` header.
 * Returns null (ignore; serve whole body), 'unsatisfiable' (416) or { start, end } inclusive.
 */
export function parseRange(header, size) {
  if (typeof header !== 'string' || !Number.isSafeInteger(size) || size < 0) return null;
  const m = /^bytes=(\d{0,15})-(\d{0,15})$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  if (m[1] === '') {
    const n = Number(m[2]);
    if (n === 0 || size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  if (m[2] !== '' && Number(m[2]) < start) return null;
  if (start >= size) return 'unsatisfiable';
  return { start, end: m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1) };
}

// HTML runs in an opaque origin (sandbox without allow-same-origin): inline
// script/style allowed there only; no network (connect/img/media/font limited
// to data:/blob:), no forms, popups, top navigation, plugins or sub-frames.
export const HTML_CSP = [
  'sandbox allow-scripts',
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'media-src data: blob:',
  'font-src data:',
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "object-src 'none'",
  "frame-ancestors 'self'",
].join('; ');
export const SVG_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; frame-ancestors 'self'";
export const INERT_CSP = "sandbox; default-src 'none'; frame-ancestors 'self'";
export const DOWNLOAD_CSP = "sandbox; default-src 'none'; frame-ancestors 'none'";

function downloadName(record) {
  const base = path.posix.basename(record.path);
  const ascii = base.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '') || `artifact.${record.type}`;
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(base)}`;
}

/** Security headers for one artifact. `download` forces an opaque attachment. */
export function artifactHeaders(record, { download = false } = {}) {
  const spec = ARTIFACT_TYPES[record?.type];
  if (!spec) throw Error('Invalid artifact record.');
  const h = {
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), usb=(), payment=(), clipboard-read=(), clipboard-write=()',
  };
  if (spec.kind === 'video') h['Accept-Ranges'] = 'bytes';
  if (download) {
    h['Content-Type'] = 'application/octet-stream';
    h['Content-Disposition'] = downloadName(record);
    h['Content-Security-Policy'] = DOWNLOAD_CSP;
    return h;
  }
  h['Content-Disposition'] = 'inline';
  if (record.type === 'html') { h['Content-Type'] = spec.mime; h['Content-Security-Policy'] = HTML_CSP; }
  else if (record.type === 'svg') { h['Content-Type'] = spec.mime; h['Content-Security-Policy'] = SVG_CSP; }
  else if (record.type === 'md') { h['Content-Type'] = 'text/plain; charset=utf-8'; h['Content-Security-Policy'] = INERT_CSP; }
  else { h['Content-Type'] = spec.mime; h['Content-Security-Policy'] = INERT_CSP; }
  return h;
}

/** Pure response plan: { status, headers, start, end }. Range honoured for video only. */
export function artifactResponse(record, { download = false, range } = {}) {
  const headers = artifactHeaders(record, { download });
  const size = record.bytes;
  let status = 200, start = 0, end = size - 1;
  if (ARTIFACT_TYPES[record.type].kind === 'video' && range != null) {
    const r = parseRange(range, size);
    if (r === 'unsatisfiable') {
      headers['Content-Range'] = `bytes */${size}`;
      headers['Content-Length'] = '0';
      return { status: 416, headers, start: 0, end: -1 };
    }
    if (r) { status = 206; ({ start, end } = r); headers['Content-Range'] = `bytes ${start}-${end}/${size}`; }
  }
  headers['Content-Length'] = String(end - start + 1);
  return { status, headers, start, end };
}

/**
 * UI contract for the lead/review view (wiring worker adds it; no new screen).
 * Suggested routes (loopback server only, same auth as the rest of the UI):
 *   GET {base}/runs/:runId/artifacts         -> { artifacts: ListItem[] }
 *   GET {base}/artifacts/:id                 -> registry.open(id, { range: req.headers.range })
 *   GET {base}/artifacts/:id?download=1      -> registry.open(id, { download: true })
 * Render every string with textContent / setAttribute, never innerHTML.
 */
export const ARTIFACT_UI_CONTRACT = Object.freeze({
  placement: 'Collapsible "Artifacts" section inside the existing lead/review run view, grouped by revision (short hash).',
  listItem: Object.freeze({
    id: '32 hex', runId: 'string', revision: 'full commit hash', shortRevision: '12 chars', title: 'plain text',
    path: 'worktree-relative path', type: 'md|svg|html|mp4|webm', kind: 'report|diagram|interactive|video',
    bytes: 'number', sizeLabel: 'e.g. 1.2 MB', sha256: '64 hex', activeContent: 'boolean (scripts present, sandboxed)',
    createdAt: 'ms epoch', previewUrl: 'string', downloadUrl: 'string', preview: '{ element, attrs, render? }',
  }),
  preview: Object.freeze({
    html: '<iframe sandbox="allow-scripts" referrerpolicy="no-referrer"> — never add allow-same-origin, allow-popups, allow-forms or allow-top-navigation.',
    svg: '<img> element (scripts never execute in image context).',
    video: '<video controls preload="metadata"> — no autoplay; server supports Range.',
    md: 'fetch as text and set <pre>.textContent; do not render as HTML.',
  }),
  serverNotes: 'Artifact routes must allow frame-ancestors self (do not send X-Frame-Options DENY on them); keep the global loopback-only listener.',
});

const units = ['B', 'KB', 'MB', 'GB'];
function sizeLabel(n) {
  let v = n, u = 0;
  while (v >= 1024 && u < units.length - 1) { v /= 1024; u++; }
  return `${u ? v.toFixed(1) : v} ${units[u]}`;
}

/** Map a record to the UI list item shape described in ARTIFACT_UI_CONTRACT. */
export function toListItem(record, { baseUrl = '/api/managed' } = {}) {
  const src = `${baseUrl}/artifacts/${encodeURIComponent(record.id)}`;
  const item = {
    id: record.id, runId: record.runId, revision: record.revision, shortRevision: record.revision.slice(0, 12),
    title: record.title, path: record.path, type: record.type, kind: record.kind, bytes: record.bytes,
    sizeLabel: sizeLabel(record.bytes), sha256: record.sha256, activeContent: !!record.activeContent,
    createdAt: record.createdAt, previewUrl: src, downloadUrl: `${src}?download=1`,
  };
  if (record.type === 'html') item.preview = { element: 'iframe', attrs: { src, sandbox: 'allow-scripts', referrerpolicy: 'no-referrer', loading: 'lazy', title: record.title } };
  else if (record.type === 'svg') item.preview = { element: 'img', attrs: { src, alt: record.title, referrerpolicy: 'no-referrer', loading: 'lazy' } };
  else if (record.kind === 'video') item.preview = { element: 'video', attrs: { src, controls: true, preload: 'metadata', playsinline: true } };
  else item.preview = { element: 'pre', attrs: {}, render: { fetch: src, as: 'textContent' } };
  return item;
}
