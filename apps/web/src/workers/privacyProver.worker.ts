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
import type { ProveJob, ProveMsg } from '../privacy/prover.ts';
import { plonkProofFromSnarkjs } from '../privacy/proof.ts';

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

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function pinned(f: { url: string; sha256: string }): Promise<Uint8Array> {
  const r = await fetch(f.url, { credentials: 'omit' });
  if (!r.ok) throw new Error(`could not download ${f.url} (HTTP ${r.status})`);
  const b = new Uint8Array(await r.arrayBuffer());
  const h = await sha256Hex(b);
  if (h !== f.sha256) throw new Error(`${f.url} does not match its pinned fingerprint; it was not used`);
  return b;
}

self.onmessage = async (ev: MessageEvent<ProveJob>) => {
  const job = ev.data;
  try {
    post({ t: 'progress', step: 'download' });
    const [wasm, zkey, vkeyBytes] = await Promise.all([pinned(job.files.wasm), pinned(job.files.zkey), pinned(job.files.vkey)]);
    await setupCurve(job.threads);
    post({ t: 'progress', step: 'prove' });
    const t0 = performance.now();
    const { proof, publicSignals } = await snarkjs.plonk.fullProve(job.input, { type: 'mem', data: wasm }, { type: 'mem', data: zkey });
    const ms = Math.round(performance.now() - t0);
    const vkey = JSON.parse(new TextDecoder().decode(vkeyBytes)) as unknown;
    if (!(await snarkjs.plonk.verify(vkey, publicSignals, proof))) throw new Error('the proof did not verify against the pinned verification key');
    // Solidity order: uint256[24] as snarkjs plonk.exportSolidityCallData.
    const s = (x: unknown) => BigInt(x as string).toString();
    post({ t: 'proved', proof: plonkProofFromSnarkjs(proof), publicSignals: publicSignals.map(s), ms });
  } catch (e) {
    post({ t: 'error', message: String((e as Error)?.message ?? e).slice(0, 300) });
  }
};
