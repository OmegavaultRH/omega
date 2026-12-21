/**
 * The narrow slice of the WebExtension API that OMEGA uses, as an injectable interface.
 * The service worker passes the real `chrome.*` objects; unit tests pass an in-memory fake (src/test/fakeChrome.ts).
 * Keeping this surface small is deliberate: every API listed here is one we have reviewed.
 */
export interface StorageArea {
  get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
  clear?(): Promise<void>;
  setAccessLevel?(o: { accessLevel: 'TRUSTED_CONTEXTS' | 'TRUSTED_AND_UNTRUSTED_CONTEXTS' }): Promise<void>;
}

export interface AlarmInfo {
  name: string;
  scheduledTime: number;
  periodInMinutes?: number;
}

export interface AlarmsApi {
  create(name: string, info: { when?: number; delayInMinutes?: number; periodInMinutes?: number }): Promise<void> | void;
  clear(name: string): Promise<boolean>;
  get(name: string): Promise<AlarmInfo | undefined>;
}

export interface PermissionsApi {
  contains(p: { origins?: string[]; permissions?: string[] }): Promise<boolean>;
  remove(p: { origins?: string[]; permissions?: string[] }): Promise<boolean>;
  getAll(): Promise<{ origins?: string[]; permissions?: string[] }>;
}

export interface RegisteredContentScript {
  id: string;
  matches?: string[];
  js?: string[];
  runAt?: 'document_start' | 'document_end' | 'document_idle';
  allFrames?: boolean;
  world?: 'ISOLATED' | 'MAIN';
  persistAcrossSessions?: boolean;
}

export interface ScriptingApi {
  registerContentScripts(scripts: RegisteredContentScript[]): Promise<void>;
  unregisterContentScripts(filter?: { ids?: string[] }): Promise<void>;
  getRegisteredContentScripts(filter?: { ids?: string[] }): Promise<RegisteredContentScript[]>;
}

export interface MessageSender {
  id?: string;
  url?: string;
  origin?: string;
  frameId?: number;
  documentId?: string;
  documentLifecycle?: string;
  tab?: { id?: number; url?: string; windowId?: number };
}

/** Everything the background needs, injected. */
export interface ExtEnv {
  runtimeId: string;
  /** chrome-extension://<id> */
  extensionOrigin: string;
  local: StorageArea;
  session: StorageArea;
  alarms: AlarmsApi;
  permissions: PermissionsApi;
  /** Undefined until the optional `scripting` permission is granted (with the first site). */
  scripting: ScriptingApi | undefined;
  /** Open an extension page (review / dashboard) in a new tab or popup window. */
  openPage(path: string, opts?: { window?: boolean }): Promise<void>;
  /** Clock (ms). Injected so tests can move time. */
  now(): number;
  /** Version from the manifest. */
  version: string;
  /** Build flavour: dev builds allow localhost handoff origins. */
  build: BuildConfig;
}

export interface BuildConfig {
  flavour: 'dev' | 'prod';
  /** Origins allowed to use the signing handoff (externally_connectable). Empty in prod unless a web-app origin is configured. */
  handoffOrigins: string[];
  /** Web app base URL that hosts the wallet-signing handoff page; undefined in prod unless configured. */
  webAppUrl?: string;
  /** Dev builds only: JSON-RPC endpoint of a local anvil (chain 31337) the built-in wallet may sign for. Never in prod. */
  devRpcUrl?: string;
  /** Base (8453) dedicated RPC provider URL from the build (checked by baseRpcOverride); absent: the public Base RPC. */
  baseRpcUrl?: string;
  /** WalletConnect project id (32 hex). Absent: WalletConnect shows as "Coming soon" and nothing connects. */
  wcProjectId?: string;
  /** Dev builds only: a local WalletConnect relay (e2e). */
  wcRelayUrl?: string;
}
