/**
 * The real WalletConnect SDK behind the narrow WcClientLike interface (src/background/wc.ts). Bundled only into
 * builds that have a WalletConnect project id: scripts/build.mjs swaps this module for wcClient.off.ts otherwise,
 * so the release without an id carries no WalletConnect code and opens no socket.
 *
 * Telemetry is off. Storage is Omega's chrome.storage.local key (no IndexedDB, no localStorage). The SDK holds session
 * encryption keys there; it never sees a wallet key.
 */
import { SignClient } from '@walletconnect/sign-client';
import type { WcClientLike, WcFactory } from './wc.ts';

export const createWcClient: WcFactory = async (o) => {
  const client = await SignClient.init({
    projectId: o.projectId,
    ...(o.relayUrl ? { relayUrl: o.relayUrl } : {}),
    metadata: o.metadata,
    storage: o.storage as never,
    telemetryEnabled: false,
    logger: 'silent',
  });
  const c: WcClientLike = {
    onProposal: (cb) => void client.on('session_proposal', (e) => cb({ ...e.params, id: e.id }, e.verifyContext)),
    onRequest: (cb) => void client.on('session_request', (e) => cb({ id: e.id, topic: e.topic, params: e.params }, e.verifyContext)),
    onSessionGone: (cb) => {
      client.on('session_delete', (e) => cb(e.topic));
      client.on('session_expire', (e) => cb(e.topic));
    },
    pair: async (uri) => {
      await client.core.pairing.pair({ uri });
    },
    approve: async (id, namespaces) => {
      const { topic } = await client.approve({ id, namespaces });
      let expiry = Math.floor(Date.now() / 1000) + 7 * 86_400;
      try {
        expiry = client.session.get(topic).expiry;
      } catch {
        /* not stored yet; the SDK default is 7 days */
      }
      return { topic, expiry };
    },
    reject: (id, reason) => client.reject({ id, reason }),
    respond: (topic, response) => client.respond({ topic, response }),
    disconnect: (topic, reason) => client.disconnect({ topic, reason }),
    sessions: () => client.session.getAll().map((s) => ({ topic: s.topic, accounts: Object.values(s.namespaces).flatMap((n) => n.accounts), expiry: s.expiry })),
    pendingRequests: () => client.getPendingSessionRequests().map((r) => ({ id: r.id, topic: r.topic, params: r.params })),
  };
  return c;
};
