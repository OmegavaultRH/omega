// A minimal local WalletConnect v2 relay for the E2E run (never used outside tests). It speaks the relay's JSON-RPC
// (irn_subscribe / irn_publish / … and the wc_proposeSession / wc_approveSession publish shortcuts) and routes the
// already-encrypted envelopes between the extension (wallet) and a Node SignClient (the "app"). It cannot read them.
// Messages for a topic nobody has subscribed to yet are kept and delivered on subscribe, like the real relay.
import { WebSocketServer } from 'ws';
import { randomBytes } from 'node:crypto';

export function startRelay(port) {
  const wss = new WebSocketServer({ port, host: '127.0.0.1' });
  /** topic → Map<socket, subscriptionId> */
  const subs = new Map();
  /** topic → [{ from, data, delivered:Set }] */
  const stored = new Map();
  const log = [];
  let nextId = Date.now() * 1000;
  let conn = 0;

  const deliver = (ws, subId, data) => ws.send(JSON.stringify({ id: nextId++, jsonrpc: '2.0', method: 'irn_subscription', params: { id: subId, data } }));
  const publish = (from, topic, message, tag) => {
    const data = { topic, message, publishedAt: Date.now(), tag: tag ?? 0 };
    const rec = { from, data, delivered: new Set() };
    const list = stored.get(topic) ?? [];
    list.push(rec);
    stored.set(topic, list.slice(-50));
    for (const [ws, subId] of subs.get(topic) ?? []) {
      if (ws === from || ws.readyState !== 1) continue;
      rec.delivered.add(ws);
      deliver(ws, subId, data);
    }
    log.push({ topic: topic.slice(0, 8), tag });
  };
  const subscribe = (ws, topic) => {
    let m = subs.get(topic);
    if (!m) subs.set(topic, (m = new Map()));
    const subId = m.get(ws) ?? randomBytes(32).toString('hex');
    m.set(ws, subId);
    for (const rec of stored.get(topic) ?? []) {
      if (rec.from === ws || rec.delivered.has(ws)) continue;
      rec.delivered.add(ws);
      setImmediate(() => ws.readyState === 1 && deliver(ws, subId, rec.data));
    }
    return subId;
  };

  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object' || !('method' in msg)) return; // acks to irn_subscription
      const p = msg.params ?? {};
      if (process.env.WC_RELAY_DEBUG) console.log('[relay]', ws._n ?? (ws._n = ++conn), msg.method, (p.topic ?? p.pairingTopic ?? (p.topics ?? []).join(',')).slice?.(0, 8) ?? '');
      const ok = (result) => ws.send(JSON.stringify({ id: msg.id, jsonrpc: '2.0', result }));
      switch (msg.method) {
        case 'irn_subscribe':
          return ok(subscribe(ws, p.topic));
        case 'irn_batchSubscribe':
          return ok((p.topics ?? []).map((t) => subscribe(ws, t)));
        case 'irn_unsubscribe':
          subs.get(p.topic)?.delete(ws);
          return ok(true);
        case 'irn_batchUnsubscribe':
          for (const s of p.subscriptions ?? []) subs.get(s.topic)?.delete(ws);
          return ok(true);
        case 'irn_publish':
          publish(ws, p.topic, p.message, p.tag);
          return ok(true);
        case 'irn_batchPublish':
          for (const m of p.messages ?? []) publish(ws, m.topic, m.message, m.tag);
          return ok(true);
        case 'irn_batchFetchMessages':
          return ok({ messages: [], hasMore: false });
        case 'wc_proposeSession':
          // The relay subscribes the proposer to the pairing topic itself (the SDK skips irn_subscribe for it).
          subscribe(ws, p.pairingTopic);
          publish(ws, p.pairingTopic, p.sessionProposal, 1100);
          return ok(true);
        case 'wc_approveSession':
          subscribe(ws, p.sessionTopic);
          publish(ws, p.pairingTopic, p.sessionProposalResponse, 1101);
          publish(ws, p.sessionTopic, p.sessionSettlementRequest, 1102);
          return ok(true);
        default:
          return ok(true);
      }
    });
    ws.on('close', () => {
      for (const m of subs.values()) m.delete(ws);
    });
  });
  return { close: () => new Promise((r) => wss.close(() => r())), log, clients: () => wss.clients.size };
}

/** In-memory key-value storage for the Node SignClient (the test "app"). */
export function memoryStorage() {
  const m = new Map();
  return {
    getKeys: async () => [...m.keys()],
    getEntries: async () => [...m.entries()],
    getItem: async (k) => m.get(k),
    setItem: async (k, v) => void m.set(k, v),
    removeItem: async (k) => void m.delete(k),
  };
}
