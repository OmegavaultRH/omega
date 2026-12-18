/**
 * Per-origin site access. The extension ships with NO host permissions and NO static content scripts.
 * Granting a site (user gesture in an extension page → chrome.permissions.request for exactly `<origin>/*`) lets the
 * worker register two scripts for that origin only, top frame only:
 *   - content.js (ISOLATED world): relays review requests to the worker; no key access.
 *   - inpage.js  (MAIN world): announces "Omega (review only)" via EIP-6963. It never replaces window.ethereum.
 * Revoking unregisters both scripts and removes the host permission. If the user removes the permission in the
 * browser's own UI, `reconcile()` (on permissions.onRemoved and on startup) drops the grant as well.
 */
import type { PermissionsApi, ScriptingApi } from '../platform/ext.ts';
import { MessageError } from './messages.ts';
import { isAllowedWebOrigin } from './sender.ts';
import { matchPattern } from './matchPattern.ts';
import { GrantsSchema, KEYS, type Grant, type TypedStore } from './store.ts';

// Per-browser pattern (Firefox match patterns cannot carry a port): src/shared/matchPattern.ts.
export { matchPattern };

export function scriptIdsFor(origin: string): [string, string] {
  let h = 0x811c9dc5;
  for (let i = 0; i < origin.length; i++) h = Math.imul(h ^ origin.charCodeAt(i), 0x01000193) >>> 0;
  const tag = h.toString(16).padStart(8, '0');
  return [`omega-cs-${tag}`, `omega-ip-${tag}`];
}

export class Grants {
  constructor(private readonly local: TypedStore, private readonly permissions: PermissionsApi, private readonly getScripting: () => ScriptingApi | undefined, private readonly allowLocalhost: boolean, private readonly now: () => number) {}

  /** `scripting` is an optional permission requested together with the first site; undefined until granted. */
  private get scripting(): ScriptingApi {
    const s = this.getScripting();
    if (!s) throw new MessageError('permission_missing', 'site access is not granted');
    return s;
  }

  async list(): Promise<Grant[]> {
    return (await this.local.readOr(KEYS.grants, GrantsSchema)).grants;
  }

  async originSet(): Promise<Set<string>> {
    return new Set((await this.list()).map((g) => g.origin));
  }

  /** Called after the page obtained the host permission from the user. Verifies it really was granted. */
  async grant(origin: string): Promise<Grant> {
    if (!isAllowedWebOrigin(origin, this.allowLocalhost)) throw new MessageError('invalid_payload', 'only https origins can be granted');
    const has = await this.permissions.contains({ permissions: ['scripting'], origins: [matchPattern(origin)] });
    if (!has) throw new MessageError('permission_missing', 'the browser has not granted access to this site');
    const [cs, ip] = scriptIdsFor(origin);
    const existing = await this.scripting.getRegisteredContentScripts({ ids: [cs, ip] });
    if (existing.length) await this.scripting.unregisterContentScripts({ ids: existing.map((s) => s.id) });
    await this.scripting.registerContentScripts([
      { id: cs, matches: [matchPattern(origin)], js: ['content.js'], runAt: 'document_start', allFrames: false, world: 'ISOLATED', persistAcrossSessions: true },
      { id: ip, matches: [matchPattern(origin)], js: ['inpage.js'], runAt: 'document_start', allFrames: false, world: 'MAIN', persistAcrossSessions: true },
    ]);
    const g: Grant = { origin, grantedAt: this.now(), scriptIds: [cs, ip] };
    await this.local.update(KEYS.grants, GrantsSchema, (s) => ({ next: { grants: [...s.grants.filter((x) => x.origin !== origin), g] }, result: undefined }));
    return g;
  }

  async revoke(origin: string): Promise<void> {
    const [cs, ip] = scriptIdsFor(origin);
    const sc = this.getScripting();
    if (sc) {
      const existing = await sc.getRegisteredContentScripts({ ids: [cs, ip] });
      if (existing.length) await sc.unregisterContentScripts({ ids: existing.map((s) => s.id) });
    }
    const left = await this.local.update(KEYS.grants, GrantsSchema, (s) => {
      const grants = s.grants.filter((x) => x.origin !== origin);
      return { next: { grants }, result: grants };
    });
    // Drop the host permission (unless another granted origin needs the same pattern: in Firefox patterns have no port);
    // drop `scripting` too once no site is left.
    const shared = left.some((g) => matchPattern(g.origin) === matchPattern(origin));
    const drop = { ...(shared ? {} : { origins: [matchPattern(origin)] }), ...(left.length === 0 ? { permissions: ['scripting'] } : {}) };
    if (drop.origins || drop.permissions) await this.permissions.remove(drop).catch(() => false);
  }

  /** Drop grants whose host permission is gone; unregister scripts that no longer have a grant. */
  async reconcile(): Promise<string[]> {
    const perms = await this.permissions.getAll();
    const have = new Set(perms.origins ?? []);
    const removed: string[] = [];
    for (const g of await this.list()) {
      if (!have.has(matchPattern(g.origin))) {
        await this.revoke(g.origin);
        removed.push(g.origin);
      }
    }
    const sc = this.getScripting();
    if (!sc) return removed;
    const live = new Set((await this.list()).flatMap((g) => g.scriptIds));
    const registered = await sc.getRegisteredContentScripts();
    const orphans = registered.filter((s) => s.id.startsWith('omega-') && !live.has(s.id)).map((s) => s.id);
    if (orphans.length) await sc.unregisterContentScripts({ ids: orphans });
    return removed;
  }
}
