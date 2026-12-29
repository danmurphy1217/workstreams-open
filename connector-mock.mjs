// In-memory GitHub/Slack-like connector for the steward's neutral connector
// interface. Dependency-free (no imports at all): it has no credentials, opens
// no sockets and makes no network calls. Everything it "sends" is appended to
// an in-memory log the tests (or a local demo) can inspect, and feedback is
// injected through the `mock` control surface.

const copy = value => structuredClone(value);

export function createMockConnector({ now = () => Date.now(), name = 'mock-github-slack' } = {}) {
  const sent = [];
  const receipts = new Map(); // idempotencyKey -> receipt
  const feed = [];
  const calls = { submitReview: 0, postComment: 0, merge: 0, publish: 0, fetchFeedback: 0 };
  let failures = 0;
  let seq = 0;

  async function record(kind, req) {
    calls[kind] += 1;
    if (!req || typeof req !== 'object' || typeof req.idempotencyKey !== 'string' || !req.idempotencyKey) {
      throw new Error('mock connector: idempotencyKey is required');
    }
    const prior = receipts.get(req.idempotencyKey);
    if (prior) return { ...copy(prior), duplicate: true };
    if (failures > 0) { failures -= 1; throw new Error('mock connector: simulated transient failure'); }
    const n = sent.length + 1;
    const receipt = { id: `mock-${kind}-${n}`, kind, at: now(), url: `mock://${name}/${kind}/${n}`, duplicate: false };
    sent.push({ kind, request: copy(req), receipt: copy(receipt) });
    receipts.set(req.idempotencyKey, receipt);
    return copy(receipt);
  }

  function push(item) {
    const id = item.id ?? `${item.source}-${++seq}`;
    const entry = { ...copy(item), id };
    feed.push(entry);
    return copy(entry);
  }

  return {
    submitReview: req => record('submitReview', req),
    postComment: req => record('postComment', req),
    merge: req => record('merge', req),
    publish: req => record('publish', req),
    async fetchFeedback({ cursor = null } = {}) {
      calls.fetchFeedback += 1;
      const start = cursor == null ? 0 : Number(cursor);
      if (!Number.isSafeInteger(start) || start < 0) throw new Error('mock connector: bad cursor');
      return { items: feed.slice(start).map(copy), cursor: String(feed.length) };
    },
    async status() {
      return { name, kind: 'mock', network: false, credentials: 'none', sent: sent.length, feedback: feed.length };
    },
    // Test/demo controls. Not part of the neutral connector interface.
    mock: {
      sent: () => copy(sent),
      calls: () => ({ ...calls }),
      failNext(count = 1) { failures = count; },
      reviewComment: ({ sha, body, author = 'reviewer', state = 'commented', path = null, line = null, id } = {}) =>
        push({ source: 'review', id, sha, body, author, state, path, line }),
      ciResult: ({ sha, check, status, url = null, body = null, id } = {}) =>
        push({ source: 'ci', id, sha, check, status, url, body }),
      chatMessage: ({ text, channel = '#dev', author = 'teammate', sha = null, actionable, id } = {}) =>
        push({ source: 'chat', id, channel, author, text, sha, ...(actionable === false ? { actionable: false } : {}) }),
      /** Re-appends every item already in the feed (at-least-once delivery). */
      redeliver() { const all = feed.map(copy); for (const item of all) feed.push(item); return all.length; },
    },
  };
}
