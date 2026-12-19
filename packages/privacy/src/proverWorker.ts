/**
 * The body of a privacy prover worker: one PLONK proof per worker. The app's worker file imports snarkjs and
 * ffjavascript and passes them in (each bundler emits its own worker), so the steps are the same everywhere:
 *  1. download the circuit wasm, the zkey and the verification key, and use them only if their sha256 equals the
 *     pinned manifest (keys.ts);
 *  2. prove (snarkjs plonk.fullProve) on this device;
 *  3. check the proof against the pinned verification key before returning it.
 * The note's secrets (the circuit's private inputs) live only in this worker, which the page terminates afterwards.
 */
import { plonkProofFromSnarkjs, type SnarkjsPlonkProof } from './proof.ts';
import { sha256Hex } from './keys.ts';
import type { ProveJob, ProveMsg } from './prover.ts';

export interface PlonkApi {
  fullProve(input: Record<string, unknown>, wasm: { type: 'mem'; data: Uint8Array }, zkey: { type: 'mem'; data: Uint8Array }): Promise<{ proof: unknown; publicSignals: readonly unknown[] }>;
  verify(vkey: unknown, publicSignals: readonly string[], proof: never): Promise<boolean>;
}

export interface ProverWorkerDeps {
  plonk: PlonkApi;
  /** Prepare the BN254 curve for `threads` threads (the app knows where its curve-thread script is served from). */
  setupCurve(threads: number): Promise<void>;
  fetchFn?: typeof fetch;
}

async function pinned(f: { url: string; sha256: string }, fetchFn: typeof fetch): Promise<Uint8Array> {
  const r = await fetchFn(f.url, { credentials: 'omit' });
  if (!r.ok) throw new Error(`could not download ${f.url} (HTTP ${r.status})`);
  const b = new Uint8Array(await r.arrayBuffer());
  const h = await sha256Hex(b);
  if (h !== f.sha256) throw new Error(`${f.url} does not match its pinned fingerprint; it was not used`);
  return b;
}

export async function runProveJob(job: ProveJob, deps: ProverWorkerDeps, post: (m: ProveMsg) => void): Promise<void> {
  const fetchFn = deps.fetchFn ?? fetch;
  try {
    post({ t: 'progress', step: 'download' });
    const [wasm, zkey, vkeyBytes] = await Promise.all([pinned(job.files.wasm, fetchFn), pinned(job.files.zkey, fetchFn), pinned(job.files.vkey, fetchFn)]);
    await deps.setupCurve(job.threads);
    post({ t: 'progress', step: 'prove' });
    const t0 = performance.now();
    const { proof, publicSignals } = await deps.plonk.fullProve(job.input, { type: 'mem', data: wasm }, { type: 'mem', data: zkey });
    const ms = Math.round(performance.now() - t0);
    const vkey = JSON.parse(new TextDecoder().decode(vkeyBytes)) as unknown;
    const signals = publicSignals.map((x) => BigInt(x as string).toString());
    if (!(await deps.plonk.verify(vkey, signals, proof as never))) throw new Error('the proof did not verify against the pinned verification key');
    // Solidity order: uint256[24] as snarkjs plonk.exportSolidityCallData.
    post({ t: 'proved', proof: plonkProofFromSnarkjs(proof as SnarkjsPlonkProof), publicSignals: signals, ms });
  } catch (e) {
    post({ t: 'error', message: String((e as Error)?.message ?? e).slice(0, 300) });
  }
}
