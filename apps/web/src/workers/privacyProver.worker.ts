/// <reference lib="webworker" />
/**
 * Privacy prover: one PLONK proof (snarkjs plonk.fullProve) per worker. The page starts a fresh worker for each
 * proof and terminates it afterwards, so the note's secrets (the circuit's private inputs) never outlive the job and
 * never leave this device. The circuit wasm, zkey and verification key are downloaded from this app's origin and used
 * only if their sha256 equals the pinned manifest (keys.ts). The proof is checked against the verification key here
 * before it is returned.
 *
 * Curve threads: ffjavascript starts helper threads from `data:` URLs, which the CSP (worker-src 'self') blocks; the
 * same thread code is served from this origin (public/ceremony/ff-thread-0.2.63.js, see ceremony.worker.ts).
 */
import * as snarkjs from 'snarkjs';
import { buildBn128 } from 'ffjavascript';
import { runProveJob, type ProveJob, type ProveMsg } from '@omega/privacy';

const THREAD_URL = '/ceremony/ff-thread-0.2.63.js';
const post = (m: ProveMsg) => (self as unknown as Worker).postMessage(m);

async function setupCurve(threads: number): Promise<void> {
  const g = globalThis as unknown as { curve_bn128?: unknown; Worker?: typeof Worker; navigator: WorkerNavigator };
  if (g.curve_bn128) return;
  if (threads > 1 && typeof g.Worker === 'function') {
    const Native = g.Worker;
    g.Worker = class extends Native {
      constructor(url: string | URL, opts?: WorkerOptions) {
        super(typeof url === 'string' && url.startsWith('data:application/javascript;base64,') ? new URL(THREAD_URL, self.location.origin) : url, opts);
      }
    } as typeof Worker;
    Object.defineProperty(g.navigator, 'hardwareConcurrency', { value: threads, configurable: true });
    await buildBn128(false);
    return;
  }
  g.curve_bn128 = await buildBn128(true);
}

// Steps (pinned download, prove, verify against the pinned key): @omega/privacy proverWorker.ts.
self.onmessage = (ev: MessageEvent<ProveJob>) => void runProveJob(ev.data, { plonk: snarkjs.plonk as never, setupCurve }, post);
