/**
 * Sender verification. The origin we act on always comes from the browser-provided `MessageSender`, never from the
 * message body. Rules:
 *  - internal: `sender.id === runtime.id` and the sender document is an extension page of THIS extension.
 *  - content:  `sender.id === runtime.id`, a top frame (`frameId === 0`), a real tab id, an https origin (or
 *              http://localhost in dev), sender.origin consistent with sender.url, and the origin is in the
 *              user-granted allowlist. Prerendered/bfcache documents are rejected.
 *  - external: (externally_connectable) top frame, origin in the build's handoff allowlist.
 */
import type { MessageSender } from '../platform/ext.ts';

export type SenderInfo =
  | { kind: 'internal'; key: string }
  | { kind: 'content'; key: string; origin: string; tabId: number }
  | { kind: 'external'; key: string; origin: string; tabId?: number };

export type SenderRejection = { rejected: true; reason: string };

export function originOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    // WHATWG URL gives extension schemes an opaque origin outside the browser; build it explicitly.
    if (u.protocol === 'chrome-extension:' || u.protocol === 'moz-extension:') return u.host ? `${u.protocol}//${u.host}` : undefined;
    if (u.origin === 'null') return undefined;
    return u.origin;
  } catch {
    return undefined;
  }
}

const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isAllowedWebOrigin(origin: string, allowLocalhost: boolean): boolean {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return false;
  }
  if (u.origin !== origin) return false;
  // WHATWG URL accepts `*` and `_` in hosts, so `https://*` or `https://*.evil.com` parsed as an origin and became the
  // match pattern `https://*/*` (every site) on grant (red team EXT-05). Only real host names or IP literals pass.
  if (!HOST_RE.test(u.hostname) && !/^\[[0-9a-f:.]+\]$/.test(u.hostname)) return false;
  if (u.protocol === 'https:') return true;
  if (allowLocalhost && u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) return true;
  return false;
}

export function classifyInternal(sender: MessageSender, runtimeId: string, extensionOrigin: string): SenderInfo | SenderRejection {
  if (sender.id !== runtimeId) return { rejected: true, reason: 'foreign extension id' };
  const o = originOf(sender.url);
  if (o !== extensionOrigin) return { rejected: true, reason: 'not an extension page' };
  if (sender.origin !== undefined && sender.origin !== extensionOrigin) return { rejected: true, reason: 'origin mismatch' };
  return { kind: 'internal', key: 'internal' };
}

export function classifyContent(sender: MessageSender, runtimeId: string, granted: ReadonlySet<string>, allowLocalhost: boolean): SenderInfo | SenderRejection {
  if (sender.id !== runtimeId) return { rejected: true, reason: 'foreign extension id' };
  if (sender.frameId !== 0) return { rejected: true, reason: 'not the top frame' };
  const tabId = sender.tab?.id;
  if (typeof tabId !== 'number' || tabId < 0) return { rejected: true, reason: 'no tab' };
  if (sender.documentLifecycle !== undefined && sender.documentLifecycle !== 'active') return { rejected: true, reason: 'inactive document' };
  const fromUrl = originOf(sender.url);
  const origin = sender.origin ?? fromUrl;
  if (!origin || (fromUrl && fromUrl !== origin)) return { rejected: true, reason: 'origin mismatch' };
  if (!isAllowedWebOrigin(origin, allowLocalhost)) return { rejected: true, reason: 'insecure origin' };
  if (!granted.has(origin)) return { rejected: true, reason: 'origin not granted' };
  return { kind: 'content', key: `content:${origin}:${tabId}`, origin, tabId };
}

export function classifyExternal(sender: MessageSender, allowed: readonly string[], allowLocalhost: boolean): SenderInfo | SenderRejection {
  // Web pages have no sender.id. An id means another extension (or its content script running on the web app's
  // origin); the manifest's `ids: []` already blocks that in Chromium, this is the in-code check (red team EXT-08).
  if (sender.id !== undefined) return { rejected: true, reason: 'extension senders are not allowed on the handoff channel' };
  if (sender.frameId !== undefined && sender.frameId !== 0) return { rejected: true, reason: 'not the top frame' };
  // A prerendered or bfcached handoff page must not consume the single fetch before the user sees it.
  if (sender.documentLifecycle !== undefined && sender.documentLifecycle !== 'active') return { rejected: true, reason: 'inactive document' };
  const fromUrl = originOf(sender.url);
  const origin = sender.origin ?? fromUrl;
  if (!origin || (fromUrl && fromUrl !== origin)) return { rejected: true, reason: 'origin mismatch' };
  if (!isAllowedWebOrigin(origin, allowLocalhost)) return { rejected: true, reason: 'insecure origin' };
  if (!allowed.includes(origin)) return { rejected: true, reason: 'origin not allow-listed for handoff' };
  return { kind: 'external', key: `external:${origin}`, origin, ...(typeof sender.tab?.id === 'number' ? { tabId: sender.tab.id } : {}) };
}
