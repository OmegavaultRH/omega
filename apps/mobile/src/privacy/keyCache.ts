/**
 * Proving-key files on the phone, next to the prover page (<documents>/privacy/keys/).
 *
 *  - Circuit programs (.wasm, the witness calculators) ship inside the app (src/privacy/device.ts copies them out of the
 *    app bundle). They are never downloaded: the app runs no code it did not ship.
 *  - Proving keys (.zkey, 4 to 81 MB) and verification keys (.vkey.json) are data. Each is downloaded once from the
 *    Omega web app's published keys, straight to a temporary file, and kept only if its size and sha256 match the key
 *    list pinned in this app (src/privacy/phoneKeys.ts). Anything else is deleted and refused.
 *  - Every use checks the file's sha256 again (native hashing, the bytes never pass through JavaScript), and the prover
 *    page checks it a third time before proving. A damaged or swapped file is deleted, so the next try downloads it
 *    again.
 */
import { KeysError, type CircuitId, type KeyFile, type ProvingKeys } from '@omega/privacy';

/** What the cache needs from the phone's file system (src/privacy/device.ts; tests use a folder on disk). */
export interface CacheFs {
  /** Size in bytes, or null when the file does not exist. */
  size(name: string): Promise<number | null>;
  /** Lowercase hex sha256 of the file's contents. */
  sha256(name: string): Promise<string>;
  remove(name: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** GET `url` into `name` (no cookies, no credentials). */
  download(url: string, name: string, onBytes?: (written: number) => void): Promise<void>;
  /** Copy a circuit program shipped inside the app to `name`. False when the app does not ship this file. */
  copyBundled(file: string, name: string): Promise<boolean>;
  /** Files currently in the folder. */
  list(): Promise<string[]>;
}

export type KeyKind = 'wasm' | 'zkey' | 'vkey';
export type CacheProgress = { file: string; kind: KeyKind; state: 'checking' | 'downloading' | 'ready'; bytes?: number; total: number };

/** Folder name the prover page reads from (proverProtocol.ts PAGE_FILE: keys/<file>). */
export const KEYS_DIR = 'keys';

export class KeyCache {
  private inflight = new Map<string, Promise<string>>();

  constructor(
    private readonly fs: CacheFs,
    private readonly onProgress: (p: CacheProgress) => void = () => undefined,
  ) {}

  /** The page-relative path of a checked copy of `entry` (downloading or copying it first when needed). */
  ensure(keys: ProvingKeys, entry: KeyFile, kind: KeyKind): Promise<string> {
    const run = this.inflight.get(entry.file) ?? this.load(keys, entry, kind).finally(() => this.inflight.delete(entry.file));
    this.inflight.set(entry.file, run);
    return run;
  }

  /** The three files of one circuit, checked; paths are relative to the prover page. */
  async ensureCircuit(keys: ProvingKeys, circuit: CircuitId): Promise<Record<KeyKind, { url: string; sha256: string }>> {
    const c = keys.manifest.circuits[circuit];
    const [wasm, zkey, vkey] = await Promise.all([this.ensure(keys, c.wasm, 'wasm'), this.ensure(keys, c.zkey, 'zkey'), this.ensure(keys, c.vkey, 'vkey')]);
    return { wasm: { url: wasm, sha256: c.wasm.sha256 }, zkey: { url: zkey, sha256: c.zkey.sha256 }, vkey: { url: vkey, sha256: c.vkey.sha256 } };
  }

  /** Delete a cached file (the prover page found it damaged). */
  async forget(file: string): Promise<void> {
    if (isKeyFileName(file)) await this.fs.remove(file).catch(() => undefined);
  }

  /** Delete files that are not in the current key list (keys from an older app version, leftover partial downloads). */
  async prune(keys: ProvingKeys): Promise<string[]> {
    const keep = new Set(Object.values(keys.manifest.circuits).flatMap((c) => [c.wasm.file, c.zkey.file, c.vkey.file]));
    const gone = (await this.fs.list()).filter((f) => !keep.has(f));
    for (const f of gone) await this.fs.remove(f).catch(() => undefined);
    return gone;
  }

  /** Bytes the phone still has to download for `circuits` (0 when all are cached and checked by size). */
  async missingBytes(keys: ProvingKeys, circuits: readonly CircuitId[]): Promise<number> {
    let n = 0;
    for (const id of circuits) {
      const c = keys.manifest.circuits[id];
      for (const e of [c.zkey, c.vkey]) if ((await this.fs.size(e.file)) !== e.bytes) n += e.bytes;
    }
    return n;
  }

  private async checked(entry: KeyFile, name: string): Promise<boolean> {
    if ((await this.fs.size(name)) !== entry.bytes) return false;
    return (await this.fs.sha256(name)).toLowerCase() === entry.sha256;
  }

  private async load(keys: ProvingKeys, entry: KeyFile, kind: KeyKind): Promise<string> {
    if (!isKeyFileName(entry.file)) throw new KeysError('bad_manifest', 'The proving-key list names an unexpected file.');
    const progress = (state: CacheProgress['state'], bytes?: number) => this.onProgress({ file: entry.file, kind, state, total: entry.bytes, ...(bytes !== undefined ? { bytes } : {}) });
    const path = `${KEYS_DIR}/${entry.file}`;
    progress('checking');
    if ((await this.fs.size(entry.file)) !== null) {
      if (await this.checked(entry, entry.file)) {
        progress('ready');
        return path;
      }
      await this.fs.remove(entry.file);
    }
    const part = `${entry.file}.part`;
    await this.fs.remove(part).catch(() => undefined);
    try {
      if (kind === 'wasm') {
        if (!(await this.fs.copyBundled(entry.file, part))) throw new KeysError('hash_mismatch', `The circuit program ${entry.file} is not part of this app version. Update the app.`);
      } else {
        progress('downloading', 0);
        try {
          await this.fs.download(`${keys.base}${entry.file}`, part, (b) => {
            if (b > entry.bytes) throw new KeysError('too_large', `${entry.file} is larger than expected.`);
            progress('downloading', b);
          });
        } catch (e) {
          if (e instanceof KeysError) throw e;
          throw new KeysError('unreachable', `Could not download ${entry.file}. Check your connection and try again.`);
        }
      }
      const size = await this.fs.size(part);
      if (size !== null && size > entry.bytes) throw new KeysError('too_large', `${entry.file} is larger than expected. It was not used.`);
      const got = size === entry.bytes ? (await this.fs.sha256(part)).toLowerCase() : `size ${size ?? 0}`;
      if (got !== entry.sha256) throw new KeysError('hash_mismatch', `${entry.file} does not match its pinned fingerprint (sha256). It was deleted and not used.`);
      await this.fs.rename(part, entry.file);
    } catch (e) {
      await this.fs.remove(part).catch(() => undefined);
      throw e;
    }
    progress('ready');
    return path;
  }
}

export const isKeyFileName = (f: string) => /^[a-z_]{3,40}\.[0-9a-f]{16}\.(wasm|zkey|vkey\.json)$/.test(f);
