/**
 * MV3 service worker entry. All listeners are registered synchronously at top level (required for MV3 wake-ups).
 * The worker keeps nothing important in memory: every handler reads chrome.storage, so a suspended or killed worker
 * resumes pending jobs and the lock state exactly as they were.
 */
import { createReadClient, txFinality } from '@omega/chain';
import type { ExtEnv } from '../platform/ext.ts';
import { BackgroundApp } from './app.ts';
import { createWcClient } from './wcClient.ts';
import { BASE_CHAIN_ID, rpcUrlFor } from '../shared/baseNetwork.ts';

const env: ExtEnv = {
  runtimeId: chrome.runtime.id,
  extensionOrigin: new URL(chrome.runtime.getURL('/')).origin,
  local: chrome.storage.local,
  session: chrome.storage.session,
  alarms: chrome.alarms,
  permissions: chrome.permissions,
  get scripting() {
    return chrome.scripting;
  },
  version: chrome.runtime.getManifest().version,
  build: __OMEGA_BUILD__,
  now: () => Date.now(),
  async openPage(path, opts) {
    const url = chrome.runtime.getURL(path);
    if (opts?.window) await chrome.windows.create({ url, type: 'popup', width: 440, height: 720, focused: true });
    else await chrome.tabs.create({ url });
  },
};

const clients = new Map<number, ReturnType<typeof createReadClient>>();
const app = new BackgroundApp(env, {
  probe: async (chainId, hash) => {
    let rc = clients.get(chainId);
    const rpcUrl = rpcUrlFor(chainId, env.build);
    if (!rc) clients.set(chainId, (rc = createReadClient(chainId, { timeoutMs: 10_000, retryCount: 1, ...(chainId === BASE_CHAIN_ID && rpcUrl ? { rpcUrl } : {}) })));
    return txFinality(rc, hash);
  },
  wc: { ...(env.build.wcProjectId ? { projectId: env.build.wcProjectId } : {}), ...(env.build.wcRelayUrl ? { relayUrl: env.build.wcRelayUrl } : {}), ...(createWcClient ? { factory: createWcClient } : {}) },
});

const ready = app.boot().catch((e) => console.warn('[omega] boot', String(e)));

chrome.runtime.onMessage.addListener((msg: unknown, sender: unknown, sendResponse: (r: unknown) => void) => {
  // Content scripts and extension pages both arrive here; the sender URL decides which channel rules apply.
  const s = sender as { url?: string };
  const channel = s.url?.startsWith(env.extensionOrigin + '/') ? 'internal' : 'content';
  ready.then(() => app.handle(msg, sender as never, channel)).then(sendResponse, () => sendResponse({ v: 1, id: 'unknown', ok: false, error: { code: 'internal', message: 'internal error' } }));
  return true;
});

chrome.runtime.onMessageExternal.addListener((msg: unknown, sender: unknown, sendResponse: (r: unknown) => void) => {
  ready.then(() => app.handle(msg, sender as never, 'external')).then(sendResponse, () => sendResponse({ v: 1, id: 'unknown', ok: false, error: { code: 'internal', message: 'internal error' } }));
  return true;
});

chrome.alarms.onAlarm.addListener((alarm: { name: string }) => {
  void ready.then(() => app.onAlarm(alarm.name));
});

chrome.runtime.onStartup.addListener(() => {
  void ready.then(async () => {
    await app.vault.lock('startup');
    await app.wallet.store.lock();
  });
});

chrome.runtime.onInstalled.addListener((d: { reason: string }) => {
  // Chromium only (Firefox has sidebar_action, configured in the manifest); the Firefox bundle drops this line.
  if (__OMEGA_BROWSER__ !== 'firefox') chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: false }).catch(() => undefined);
  if (d.reason === 'install') void chrome.tabs.create({ url: chrome.runtime.getURL('onboarding.html') });
});

chrome.permissions.onRemoved.addListener(() => {
  void ready.then(() => app.grants.reconcile());
});

// Test/diagnostic hook used by the E2E harness via the service-worker target (no messaging surface).
(globalThis as { __omegaPollNow?: () => Promise<number> }).__omegaPollNow = () => app.pollNow();
