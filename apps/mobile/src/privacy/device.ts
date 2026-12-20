/**
 * Privacy pools on the phone, wired to the device: the folder for the prover page and its key files
 * (<documents>/privacy/), the key cache on expo-file-system (native download and native sha256, so 80 MB keys never
 * pass through JavaScript), the circuit programs shipped in the app bundle (expo-asset), and the shared code's proving
 * worker (@omega/privacy setPrivacyRuntime) backed by the hidden prover page (ProverWebView.tsx).
 */
import { Asset } from 'expo-asset';
import { Directory, DownloadTask, File, Paths } from 'expo-file-system';
import { setPrivacyRuntime, type ProvingKeys } from '@omega/privacy';
import { CIRCUIT_WASM_ASSETS } from './circuitAssets.generated';
import { KeyCache, type CacheFs, type CacheProgress } from './keyCache';
import { phoneProverWorker } from './proverHost';
import { proverPageHost } from './pageHost';
import { PROVER_PAGE_HTML, PROVER_PAGE_SHA256 } from './proverPage.generated';
import { phoneProvingKeys } from './phoneKeys';
import { fileSealedBackend, hasNotesBackend, setNotesBackend, type TextFile } from './notes';

export const PRIVACY_DIR = () => new Directory(Paths.document, 'privacy');
const keysDir = () => new Directory(PRIVACY_DIR(), 'keys');

function ensureDirs(): void {
  const root = PRIVACY_DIR();
  if (!root.exists) root.create({ intermediates: true, idempotent: true });
  const k = keysDir();
  if (!k.exists) k.create({ intermediates: true, idempotent: true });
}

const file = (name: string) => new File(keysDir(), name);

export const deviceCacheFs: CacheFs = {
  async size(name) {
    ensureDirs();
    const f = file(name);
    return f.exists ? (f.info().size ?? 0) : null;
  },
  sha256: (name) => file(name).digest('SHA-256'),
  async remove(name) {
    const f = file(name);
    if (f.exists) f.delete();
  },
  async rename(from, to) {
    const dest = file(to);
    if (dest.exists) dest.delete();
    await file(from).move(dest);
  },
  async download(url, name, onBytes) {
    ensureDirs();
    const task = new DownloadTask(url, file(name));
    const sub = onBytes ? task.addListener('progress', (p) => onBytes(p.bytesWritten)) : null;
    try {
      const out = await task.downloadAsync();
      if (!out) throw new Error('download paused');
    } finally {
      sub?.remove();
      task.release();
    }
  },
  async copyBundled(name, dest) {
    const mod = CIRCUIT_WASM_ASSETS[name];
    if (mod === undefined) return false;
    ensureDirs();
    const a = Asset.fromModule(mod);
    await a.downloadAsync();
    if (!a.localUri) return false;
    const out = file(dest);
    if (out.exists) out.delete();
    await new File(a.localUri).copy(out);
    return true;
  },
  async list() {
    ensureDirs();
    return keysDir()
      .list()
      .filter((x): x is File => x instanceof File)
      .map((f) => f.name);
  },
};

/** The prover page as a file next to the keys (the WebView reads only that folder). Rewritten when the app changes it. */
export function proverPageUri(): { page: string; dir: string } {
  ensureDirs();
  const root = PRIVACY_DIR();
  const name = `prover.${PROVER_PAGE_SHA256.slice(0, 16)}.html`;
  const f = new File(root, name);
  if (!f.exists) {
    for (const x of root.list()) if (x instanceof File && /^prover\..*\.html$/.test(x.name)) x.delete();
    f.create();
    f.writeSync(PROVER_PAGE_HTML);
  }
  return { page: f.uri, dir: root.uri };
}

const progressSubs = new Set<(p: CacheProgress) => void>();
/** Download and check progress of key files (the screen shows it while a proof waits for its keys). */
export function onKeyProgress(cb: (p: CacheProgress) => void): () => void {
  progressSubs.add(cb);
  return () => void progressSubs.delete(cb);
}

let cache: KeyCache | null = null;
export function deviceKeyCache(): KeyCache {
  return (cache ??= new KeyCache(deviceCacheFs, (p) => progressSubs.forEach((cb) => cb(p))));
}

/** The sealed notes file (only ciphertext): <documents>/privacy/notes.omgs, replaced in one step on every save. */
export const deviceNotesFile: TextFile = {
  async read() {
    ensureDirs();
    const f = new File(PRIVACY_DIR(), 'notes.omgs');
    return f.exists ? f.text() : null;
  },
  async write(v) {
    ensureDirs();
    const tmp = new File(PRIVACY_DIR(), 'notes.omgs.tmp');
    if (tmp.exists) tmp.delete();
    tmp.create();
    await tmp.write(v);
    const f = new File(PRIVACY_DIR(), 'notes.omgs');
    if (f.exists) f.delete();
    await tmp.move(f);
  },
  async remove() {
    const f = new File(PRIVACY_DIR(), 'notes.omgs');
    if (f.exists) f.delete();
  },
};

/** The notes file on this phone (called before the privacy screens read the notes). */
export function installPhoneNotes(): void {
  if (!hasNotesBackend()) setNotesBackend(fileSealedBackend(deviceNotesFile));
}

let installed: ProvingKeys | null = null;
/** Start-up of the privacy screens: the pinned keys and the shared code's proving worker. Throws a KeysError. */
export function installPhonePrivacy(chainId: number): ProvingKeys {
  if (installed) return installed;
  const keys = phoneProvingKeys(chainId);
  setPrivacyRuntime({ proverWorker: () => phoneProverWorker({ cache: deviceKeyCache(), keys: () => keys, page: proverPageHost }) });
  installed = keys;
  void deviceKeyCache().prune(keys).catch(() => undefined);
  return keys;
}
