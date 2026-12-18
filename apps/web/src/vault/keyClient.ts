/**
 * Promise wrapper around the key worker. Passphrases are passed once and dropped; results are public data.
 *
 * Two kinds of worker:
 *  - the shared device-key worker (createDeviceKey, signPossession, checkUnlock);
 *  - an isolated one-shot recovery session (createRecovery, verifyRecovery). Before it starts, the shared
 *    worker is terminated, which discards its whole heap (any device key material left there); the recovery op
 *    then runs in a new worker that is terminated as soon as it answers. Device and recovery keys never share a
 *    worker. This is still the same browser, not the separate device that docs/key-lifecycle.md §8 recommends
 *    (threat model G-W5); the UI says so.
 */
import type { BackupCheck, RecoveryRequest, VaultAction } from '@omega/crypto';
import type { DeviceKeyResult, KeyOp, PairingAnswerResult, RecoveryKitResult, SignedProof } from './keyOps.ts';

type Reply = { id: number; ok: boolean; result?: unknown; error?: { message: string; code?: string } };
export interface WorkerLike {
  postMessage(msg: unknown): void;
  terminate(): void;
  onmessage: ((ev: MessageEvent<Reply>) => void) | null;
}
export type WorkerFactory = (name: 'omega-keys' | 'omega-recovery-session') => WorkerLike;

const defaultFactory: WorkerFactory = (name) => new Worker(new URL('../workers/keys.worker.ts', import.meta.url), { type: 'module', name }) as unknown as WorkerLike;
let factory: WorkerFactory = defaultFactory;
/** Tests only. */
export function setWorkerFactory(f: WorkerFactory | null): void {
  endDeviceSession();
  factory = f ?? defaultFactory;
}

let shared: WorkerLike | undefined;
let seq = 0;
const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; worker: WorkerLike }>();

function wire(w: WorkerLike): WorkerLike {
  w.onmessage = (ev) => {
    const p = pending.get(ev.data.id);
    if (!p) return;
    pending.delete(ev.data.id);
    if (ev.data.ok) p.resolve(ev.data.result);
    else {
      const err = new Error(ev.data.error?.message ?? 'key operation failed') as Error & { code?: string };
      if (ev.data.error?.code) err.code = ev.data.error.code;
      p.reject(err);
    }
  };
  return w;
}

function send<T>(w: WorkerLike, req: KeyOp): Promise<T> {
  const id = ++seq;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: resolve as (v: unknown) => void, reject, worker: w });
    w.postMessage({ id, req });
  });
}

function sharedWorker(): WorkerLike {
  return (shared ??= wire(factory('omega-keys')));
}

/** Terminates the shared device-key worker (its heap is discarded). Pending calls on it are rejected. */
export function endDeviceSession(): void {
  if (!shared) return;
  const w = shared;
  shared = undefined;
  w.terminate();
  for (const [id, p] of pending) {
    if (p.worker !== w) continue;
    pending.delete(id);
    p.reject(new Error('Key session ended.'));
  }
}

async function isolated<T>(req: KeyOp): Promise<T> {
  endDeviceSession();
  const w = wire(factory('omega-recovery-session'));
  try {
    return await send<T>(w, req);
  } finally {
    w.terminate();
  }
}

export const keyClient = {
  createDeviceKey: (passphrase: string, chainId: number) => send<DeviceKeyResult>(sharedWorker(), { op: 'createDeviceKey', passphrase, chainId }),
  /** Separate session: device worker ended first, new worker, terminated afterwards. */
  createRecovery: (passphrase: string, chainId: number) => isolated<RecoveryKitResult>({ op: 'createRecovery', passphrase, chainId }),
  /** Decrypts the recovery key, so it gets the same isolation as createRecovery. */
  verifyRecovery: (container: Uint8Array, passphrase: string, expectedHash: `0x${string}`) => isolated<BackupCheck>({ op: 'verifyRecovery', container, passphrase, expectedHash }),
  signPossession: (container: Uint8Array, passphrase: string, domain: { chainId: number; vault: `0x${string}` }, role: 1 | 2, challengeHash: `0x${string}`) =>
    role === 2
      ? isolated<SignedProof>({ op: 'signPossession', container, passphrase, domain, role, challengeHash })
      : send<SignedProof>(sharedWorker(), { op: 'signPossession', container, passphrase, domain, role, challengeHash }),
  /** Device authorization of one vault action (the review showed it first). Same worker as the other device ops. */
  signAction: (container: Uint8Array, passphrase: string, domain: { chainId: number; vault: `0x${string}` }, action: VaultAction) =>
    send<SignedProof & { digest: `0x${string}` }>(sharedWorker(), { op: 'signAction', container, passphrase, domain, action }),
  /** New device: fresh key + answer to a pairing offer (shared device worker). */
  answerPairing: (offer: string, label: string, passphrase: string, nowSeconds = Math.floor(Date.now() / 1000)) => send<PairingAnswerResult>(sharedWorker(), { op: 'answerPairing', offer, label, passphrase, nowSeconds }),
  /** Opens the recovery kit, so it gets the same isolation as createRecovery. */
  signRecovery: (container: Uint8Array, passphrase: string, domain: { chainId: number; vault: `0x${string}` }, expectedHash: `0x${string}`, request: RecoveryRequest) =>
    isolated<SignedProof & { digest: `0x${string}` }>({ op: 'signRecovery', container, passphrase, domain, expectedHash, request }),
  /** 24-word vault backup: the phrase is handled in an isolated session, like the recovery kit. */
  phraseRecoveryKey: (mnemonic: string, chainId: number) => isolated<{ keyHash: `0x${string}` }>({ op: 'phraseRecoveryKey', mnemonic, chainId }),
  signPossessionPhrase: (mnemonic: string, domain: { chainId: number; vault: `0x${string}` }, challengeHash: `0x${string}`) => isolated<SignedProof>({ op: 'signPossessionPhrase', mnemonic, domain, challengeHash }),
  signRecoveryPhrase: (mnemonic: string, domain: { chainId: number; vault: `0x${string}` }, expectedHash: `0x${string}`, request: RecoveryRequest) =>
    isolated<SignedProof & { digest: `0x${string}` }>({ op: 'signRecoveryPhrase', mnemonic, domain, expectedHash, request }),
  /** Re-locks a device key under a new passphrase (wallet password changed). */
  resealDevice: (container: Uint8Array, oldPassphrase: string, newPassphrase: string) => send<{ container: Uint8Array; keyHash: `0x${string}` }>(sharedWorker(), { op: 'resealDevice', container, oldPassphrase, newPassphrase }),
  checkUnlock: (container: Uint8Array, passphrase: string) => send<{ ok: true; keyHash: `0x${string}` } | { ok: false }>(sharedWorker(), { op: 'checkUnlock', container, passphrase }),
};
