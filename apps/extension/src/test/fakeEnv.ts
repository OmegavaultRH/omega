/** In-memory WebExtension fakes for unit tests. `restartWorker()` simulates an MV3 worker kill: storage survives, memory does not. */
import type { AlarmInfo, ExtEnv, RegisteredContentScript, StorageArea } from '../platform/ext.ts';
import { BackgroundApp, type AppOptions } from '../background/app.ts';

export class MemArea implements StorageArea {
  data = new Map<string, unknown>();
  accessLevel = 'TRUSTED_AND_UNTRUSTED_CONTEXTS';
  async get(keys?: string | string[] | null) {
    const out: Record<string, unknown> = {};
    const list = keys == null ? [...this.data.keys()] : Array.isArray(keys) ? keys : [keys];
    for (const k of list) if (this.data.has(k)) out[k] = structuredClone(this.data.get(k));
    return out;
  }
  async set(items: Record<string, unknown>) {
    for (const [k, v] of Object.entries(items)) this.data.set(k, structuredClone(v));
  }
  async remove(keys: string | string[]) {
    for (const k of Array.isArray(keys) ? keys : [keys]) this.data.delete(k);
  }
  async clear() {
    this.data.clear();
  }
  async setAccessLevel(o: { accessLevel: string }) {
    this.accessLevel = o.accessLevel;
  }
  dump(): string {
    return JSON.stringify(Object.fromEntries(this.data));
  }
}

export const RUNTIME_ID = 'abcdefghijklmnopabcdefghijklmnop';
export const EXT_ORIGIN = `chrome-extension://${RUNTIME_ID}`;

export function makeEnv(over: Partial<ExtEnv> = {}) {
  let clock = 1_900_000_000_000;
  const local = new MemArea();
  const session = new MemArea();
  const alarms = new Map<string, AlarmInfo>();
  const origins = new Set<string>();
  const scripts = new Map<string, RegisteredContentScript>();
  const opened: string[] = [];
  const removedPermissions: string[] = [];
  const env: ExtEnv = {
    runtimeId: RUNTIME_ID,
    extensionOrigin: EXT_ORIGIN,
    local,
    session,
    alarms: {
      create(name, info) {
        alarms.set(name, { name, scheduledTime: info.when ?? clock + (info.delayInMinutes ?? info.periodInMinutes ?? 0) * 60_000, ...(info.periodInMinutes ? { periodInMinutes: info.periodInMinutes } : {}) });
      },
      async clear(name) {
        return alarms.delete(name);
      },
      async get(name) {
        return alarms.get(name);
      },
    },
    permissions: {
      async contains(p) {
        return (p.origins ?? []).every((o) => origins.has(o)) && (p.permissions ?? []).every((x) => x !== 'scripting' || origins.size > 0);
      },
      async remove(p) {
        for (const o of p.origins ?? []) origins.delete(o);
        if (p.permissions?.includes('scripting')) removedPermissions.push('scripting');
        return true;
      },
      async getAll() {
        return { origins: [...origins], permissions: ['storage', 'sidePanel', 'alarms'] };
      },
    },
    scripting: {
      async registerContentScripts(list) {
        for (const s of list) {
          if (scripts.has(s.id)) throw new Error(`Duplicate script ID '${s.id}'`);
          scripts.set(s.id, s);
        }
      },
      async unregisterContentScripts(f) {
        for (const id of f?.ids ?? [...scripts.keys()]) scripts.delete(id);
      },
      async getRegisteredContentScripts(f) {
        return [...scripts.values()].filter((s) => !f?.ids || f.ids.includes(s.id));
      },
    },
    async openPage(path) {
      opened.push(path);
    },
    now: () => clock,
    version: '0.1.0',
    build: { flavour: 'dev', handoffOrigins: ['http://localhost:5173'], webAppUrl: 'http://localhost:5173' },
    ...over,
  };
  return {
    env,
    local,
    session,
    alarms,
    origins,
    scripts,
    opened,
    removedPermissions,
    advance(ms: number) {
      clock += ms;
    },
    now: () => clock,
  };
}

export const FAST_KDF = { kind: 'argon2id', mKiB: 64, t: 1, p: 1 } as const;

export function makeApp(fx: ReturnType<typeof makeEnv>, opts: AppOptions = {}) {
  return new BackgroundApp(fx.env, { kdf: FAST_KDF, allowWeakKdf: true, ...opts });
}

export const internalSender = { id: RUNTIME_ID, url: `${EXT_ORIGIN}/popup.html`, origin: EXT_ORIGIN };
export const contentSender = (origin: string, extra: Record<string, unknown> = {}) => ({ id: RUNTIME_ID, url: `${origin}/swap`, origin, frameId: 0, tab: { id: 7 }, documentLifecycle: 'active', ...extra });

let n = 0;
export const rid = () => `req_${(++n).toString().padStart(8, '0')}`;
export const msg = (type: string, payload: unknown = {}, id = rid()) => ({ v: 1, id, type, payload });
