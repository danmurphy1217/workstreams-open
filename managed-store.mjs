import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const reserved = new Set([
  'run', 'runs', 'event', 'events', 'agent', 'agents', 'lease', 'leases',
  'human', 'decision', 'decisions', 'approval', 'approvals', 'budget', 'budgets',
  'audit', 'verification', 'harness', 'coordination_records', 'coordination_rate',
]);
const reads = new Set(['collections', 'get', 'list']);
const writes = new Set(['put', 'claim', 'append', 'release']);
const actionFields = {
  collections: [], get: ['collection', 'key'], list: ['collection', 'limit', 'after'],
  put: ['collection', 'key', 'value', 'ifVersion'],
  claim: ['collection', 'key', 'value'],
  append: ['collection', 'key', 'value'],
  release: ['collection', 'key'],
};

function token(value, label, pattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/) {
  if (typeof value !== 'string' || !pattern.test(value)) throw Error('Invalid ' + label + '.');
  return value;
}

function namespace(name) {
  token(name, 'collection name', /^[a-z][a-z0-9_-]{0,47}$/);
  if (reserved.has(name) || /^(?:sqlite|sys|system|harness|runtime|managed)[_-]/.test(name)) {
    throw Error('That collection name is reserved for Workstreams.');
  }
  return name;
}

function json(value, limit, label) {
  let encoded;
  try { encoded = JSON.stringify(value); } catch { throw Error(label + ' must be JSON.'); }
  if (encoded === undefined) throw Error(label + ' must be JSON.');
  if (Buffer.byteLength(encoded) > limit) throw Error(label + ' exceeds the size limit.');
  return encoded;
}

function record(row) {
  if (!row) return null;
  return {
    key: row.record_key, value: JSON.parse(row.value), author: row.author, createdBy: row.created_by,
    createdAt: new Date(row.created_ms).toISOString(), updatedAt: new Date(row.updated_ms).toISOString(),
    claimedBy: row.claimed_by, version: row.version, appendOnly: Boolean(row.append_only),
  };
}

export function openManagedStore(file, {
  clock = Date.now, maxBytes = 8_192, maxCollections = 24, maxRecords = 768, requestsPerMinute = 100,
} = {}) {
  if (file !== ':memory:') {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    closeSync(openSync(file, 'a', 0o600));
  }
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA foreign_keys=ON;
    PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS managed_runs (
      id TEXT PRIMARY KEY,
      body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS managed_events (
      seq INTEGER PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES managed_runs(id),
      type TEXT NOT NULL,
      data TEXT NOT NULL,
      at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS managed_events_run ON managed_events(run_id, seq);
    CREATE TABLE IF NOT EXISTS coordination_records (
      run_id TEXT NOT NULL REFERENCES managed_runs(id),
      collection TEXT NOT NULL,
      record_key TEXT NOT NULL,
      value TEXT NOT NULL,
      author TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_ms INTEGER NOT NULL,
      updated_ms INTEGER NOT NULL,
      claimed_by TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      append_only INTEGER NOT NULL DEFAULT 0 CHECK(append_only IN (0,1)),
      PRIMARY KEY(run_id, collection, record_key)
    );
    CREATE TABLE IF NOT EXISTS coordination_rate (
      run_id TEXT NOT NULL REFERENCES managed_runs(id),
      actor TEXT NOT NULL,
      minute INTEGER NOT NULL,
      hits INTEGER NOT NULL,
      PRIMARY KEY(run_id, actor)
    );
    CREATE TABLE IF NOT EXISTS managed_routines (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      version INTEGER NOT NULL,
      body TEXT NOT NULL
    );
    -- Additive (Boris wiring): versioned JSON documents for project policy, tool
    -- enablement, steward state, optimization runs and the artifact index.
    -- Never touches the tables above; existing records are preserved.
    CREATE TABLE IF NOT EXISTS managed_kv (
      ns TEXT NOT NULL,
      record_key TEXT NOT NULL,
      version INTEGER NOT NULL,
      body TEXT NOT NULL,
      updated_ms INTEGER NOT NULL,
      PRIMARY KEY(ns, record_key)
    );
  `);
  const sql = {
    all: db.prepare('SELECT body FROM managed_runs ORDER BY rowid'),
    run: db.prepare('SELECT id FROM managed_runs WHERE id=?'),
    save: db.prepare('INSERT INTO managed_runs(id,body) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body'),
    event: db.prepare('INSERT INTO managed_events(run_id,type,data,at_ms) VALUES(?,?,?,?)'),
    events: db.prepare('SELECT * FROM managed_events WHERE run_id=? AND seq>? ORDER BY seq LIMIT ?'),
    dialogue: db.prepare("SELECT * FROM managed_events WHERE run_id=? AND type IN ('human_direction','lead_message') ORDER BY seq DESC LIMIT 100"),
    count: db.prepare('SELECT COUNT(*) AS n FROM coordination_records WHERE run_id=?'),
    groups: db.prepare('SELECT collection,COUNT(*) AS n FROM coordination_records WHERE run_id=? GROUP BY collection ORDER BY collection'),
    group: db.prepare('SELECT 1 FROM coordination_records WHERE run_id=? AND collection=? LIMIT 1'),
    get: db.prepare('SELECT * FROM coordination_records WHERE run_id=? AND collection=? AND record_key=?'),
    list: db.prepare('SELECT * FROM coordination_records WHERE run_id=? AND collection=? AND record_key>? ORDER BY record_key LIMIT ?'),
    preview: db.prepare('SELECT * FROM coordination_records WHERE run_id=? AND collection=? ORDER BY updated_ms DESC,record_key LIMIT 20'),
    insert: db.prepare(`INSERT INTO coordination_records
      (run_id,collection,record_key,value,author,created_by,created_ms,updated_ms,claimed_by,append_only)
      VALUES(?,?,?,?,?,?,?,?,?,?)`),
    update: db.prepare(`UPDATE coordination_records SET value=?, author=?, updated_ms=?, version=version+1
      WHERE run_id=? AND collection=? AND record_key=?`),
    own: db.prepare(`UPDATE coordination_records SET claimed_by=?, author=?, updated_ms=?, version=version+1
      WHERE run_id=? AND collection=? AND record_key=?`),
    clearActor: db.prepare(`UPDATE coordination_records SET claimed_by=NULL, author='runtime', updated_ms=?, version=version+1
      WHERE run_id=? AND claimed_by=?`),
    rate: db.prepare(`INSERT INTO coordination_rate(run_id,actor,minute,hits) VALUES(?,?,?,1)
      ON CONFLICT(run_id,actor) DO UPDATE SET hits=CASE WHEN minute=excluded.minute THEN hits+1 ELSE 1 END, minute=excluded.minute
      RETURNING hits`),
    routines: db.prepare('SELECT body FROM managed_routines ORDER BY rowid'),
    routineInsert: db.prepare('INSERT INTO managed_routines(id,owner,version,body) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING'),
    routineUpdate: db.prepare('UPDATE managed_routines SET version=?, body=? WHERE id=? AND owner=? AND version=?'),
    routineDelete: db.prepare('DELETE FROM managed_routines WHERE id=?'),
    kvGet: db.prepare('SELECT version, body FROM managed_kv WHERE ns=? AND record_key=?'),
    kvInsert: db.prepare('INSERT INTO managed_kv(ns,record_key,version,body,updated_ms) VALUES(?,?,1,?,?) ON CONFLICT DO NOTHING'),
    kvUpdate: db.prepare('UPDATE managed_kv SET version=version+1, body=?, updated_ms=? WHERE ns=? AND record_key=? AND version=?'),
    kvKeys: db.prepare('SELECT record_key FROM managed_kv WHERE ns=? AND substr(record_key,1,?)=? ORDER BY record_key'),
    kvDelete: db.prepare('DELETE FROM managed_kv WHERE ns=? AND record_key=? AND version=?'),
  };
  const timestamp = () => Math.trunc(clock());
  function existing(id) {
    token(id, 'run ID');
    if (!sql.run.get(id)) throw Error('Managed run not found.');
  }
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  // This boundary accepts only runtime-stamped actor IDs. Agent inputs never set
  // identity, query harness tables, or execute SQL.
  function workspace(runId, actorId, action, input = {}) {
    existing(runId);
    token(actorId, 'actor ID');
    if (!reads.has(action) && !writes.has(action)) throw Error('Unknown coordination action.');
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !actionFields[action].includes(k))) {
      throw Error('Unexpected coordination input.');
    }
    const collection = action === 'collections' ? null : namespace(input.collection);
    const key = ['collections','list'].includes(action) ? null
      : (action === 'append' && input.key === undefined ? randomUUID() : token(input.key, 'record key'));
    const now = timestamp();
    if (sql.rate.get(runId, actorId, Math.floor(now / 60_000)).hits > requestsPerMinute) {
      throw Error('Coordination request rate limit reached.');
    }
    if (action === 'collections') return sql.groups.all(runId).map(row => row.collection);
    if (action === 'list') {
      const limit = input.limit ?? 40;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 60) throw Error('Invalid coordination page size.');
      const after = input.after === undefined ? '' : token(input.after, 'record cursor');
      return sql.list.all(runId, collection, after, limit).map(record);
    }
    if (action === 'get') return record(sql.get.get(runId, collection, key));

    return transaction(() => {
      const row = sql.get.get(runId, collection, key);
      if (action === 'release') {
        if (!row || row.claimed_by !== actorId) return { released: false, record: record(row) };
        sql.own.run(null, actorId, now, runId, collection, key);
        return { released: true, record: record(sql.get.get(runId, collection, key)) };
      }
      if (action === 'claim' && row) {
        if (row.append_only || (row.claimed_by && row.claimed_by !== actorId)) {
          return { claimed: false, record: record(row) };
        }
        if (!row.claimed_by) sql.own.run(actorId, actorId, now, runId, collection, key);
        return { claimed: true, record: record(sql.get.get(runId, collection, key)) };
      }
      if (action === 'put' && Object.hasOwn(input, 'ifVersion') &&
          (!Number.isSafeInteger(input.ifVersion) || input.ifVersion < 0 || input.ifVersion !== (row?.version ?? 0))) {
        throw Error('Coordination version changed. Read the record before writing.');
      }
      if (row && (action === 'append' || row.append_only)) throw Error('Append-only records cannot be replaced.');
      if (row?.claimed_by && row.claimed_by !== actorId) throw Error('That coordination record is claimed by another agent.');
      const value = json(action === 'claim' ? (input.value ?? null) : input.value, maxBytes, 'Coordination value');
      if (!row) {
        if (sql.count.get(runId).n >= maxRecords) throw Error('Coordination record limit reached.');
        if (!sql.group.get(runId, collection) && sql.groups.all(runId).length >= maxCollections) {
          throw Error('Coordination collection limit reached.');
        }
        sql.insert.run(runId, collection, key, value, actorId, actorId, now, now, action === 'claim' ? actorId : null, action === 'append' ? 1 : 0);
      } else {
        sql.update.run(value, actorId, now, runId, collection, key);
      }
      const result = record(sql.get.get(runId, collection, key));
      return action === 'claim' ? { claimed: true, record: result } : result;
    });
  }

  /**
   * Versioned documents for runtime-owned (never agent-addressable) state.
   * get(key) -> {version, value} | null
   * cas(key, expectedVersion, value) -> new version; expectedVersion 0 = must not exist.
   *   Throws {code:'CAS_CONFLICT'} on a version mismatch.
   * keys(prefix) -> sorted keys; remove(key, expectedVersion) -> bool.
   */
  function documents(ns, { limit = 256 * 1024 } = {}) {
    token(ns, 'document namespace', /^[a-z][a-z0-9_-]{0,31}$/);
    const conflict = key => Object.assign(Error('Version conflict for ' + key + '.'), { code: 'CAS_CONFLICT' });
    const docKey = key => {
      if (typeof key !== 'string' || !key || key.length > 300 || key.includes('\0')) throw Error('Invalid document key.');
      return key;
    };
    return {
      get(key) {
        const row = sql.kvGet.get(ns, docKey(key));
        return row ? { version: row.version, value: JSON.parse(row.body) } : null;
      },
      cas(key, expectedVersion, value) {
        docKey(key);
        if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) throw Error('Invalid document version.');
        const body = json(value, limit, 'Document');
        const changed = expectedVersion === 0
          ? sql.kvInsert.run(ns, key, body, timestamp()).changes
          : sql.kvUpdate.run(body, timestamp(), ns, key, expectedVersion).changes;
        if (Number(changed) !== 1) throw conflict(key);
        return expectedVersion + 1;
      },
      keys(prefix = '') {
        const p = String(prefix);
        return sql.kvKeys.all(ns, p.length, p).map(row => row.record_key);
      },
      remove(key, expectedVersion) {
        return Number(sql.kvDelete.run(ns, docKey(key), expectedVersion).changes) === 1;
      },
    };
  }

  return {
    load: () => sql.all.all().map(row => JSON.parse(row.body)),
    save(run) {
      if (!run || typeof run !== 'object' || Array.isArray(run)) throw Error('Invalid managed run.');
      const id = token(run.id, 'run ID');
      sql.save.run(id, json(run, 2 ** 20, 'Managed run'));
    },
    event(runId, type, data = null) {
      existing(runId);
      token(type, 'event type');
      const at = timestamp();
      return Number(sql.event.run(runId, type, json(data, 64 * 1024, 'Event data'), at).lastInsertRowid);
    },
    events(runId, { after = 0, limit = 500 } = {}) {
      existing(runId);
      if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 2_000) {
        throw Error('Invalid event page.');
      }
      return sql.events.all(runId, after, limit).map(row => ({
        seq: row.seq, type: row.type, at: new Date(row.at_ms).toISOString(), data: JSON.parse(row.data),
      }));
    },
    dialogue(runId) {
      existing(runId);
      return sql.dialogue.all(runId).reverse().map(row=>({
        seq:row.seq,role:row.type==='human_direction'?'user':'lead',at:new Date(row.at_ms).toISOString(),text:JSON.parse(row.data).text
      }));
    },
    workspace,
    releaseClaims(runId, actorId) {
      existing(runId);
      token(actorId, 'actor ID');
      return Number(sql.clearActor.run(timestamp(), runId, actorId).changes);
    },
    snapshot(runId) {
      existing(runId);
      return { collections: sql.groups.all(runId).map(({ collection: name, n: count }) => ({
        name, count, records: sql.preview.all(runId, name).reverse().map(record),
      })) };
    },
    // Routines: durable compare-and-swap so two schedulers or a restart cannot both claim a start.
    loadRoutines: () => sql.routines.all().map(row => JSON.parse(row.body)),
    saveRoutine(routine, expectedVersion) {
      if (!routine || typeof routine !== 'object' || routine.version !== expectedVersion + 1) throw Error('Invalid routine.');
      const id = token(routine.id, 'routine ID'), body = json(routine, 64 * 1024, 'Routine');
      const changed = expectedVersion === 0
        ? sql.routineInsert.run(id, routine.owner, routine.version, body).changes
        : sql.routineUpdate.run(routine.version, body, id, routine.owner, expectedVersion).changes;
      return Number(changed) === 1;
    },
    deleteRoutine: id => Number(sql.routineDelete.run(token(id, 'routine ID')).changes) === 1,
    documents,
    // The same teams.sqlite connection, for additive project tables (projects.mjs sqliteProjectStore).
    database: db,
    close: () => db.close(),
  };
}
