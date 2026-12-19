/**
 * On-device proving (live networks): builds the circuit's inputs on this device and runs snarkjs in a fresh worker
 * (the app's prover worker, set with setPrivacyRuntime; web: workers/privacyProver.worker.ts) with the pinned proving keys (keys.ts). The note's secrets go only to that
 * worker, which is terminated after the proof. Nothing is sent to a server.
 *
 * The devnet keeps its local prover process (services.ts prove / proveRagequit): same requests, same answers.
 */
import type { PlonkProof, ProofRequest, RagequitRequest } from './actions.ts';
import { circuitFiles, type CircuitId, type ProvingKeys } from './keys.ts';
import { merklePath, TREE_DEPTH } from './merkle.ts';
import { privacyRuntime, type WorkerFactory } from './runtime.ts';

export type { WorkerFactory };

export interface ProveJob {
  circuit: CircuitId;
  input: Record<string, string | string[]>;
  files: ReturnType<typeof circuitFiles>;
  threads: number;
}
export type ProveMsg = { t: 'progress'; step: 'download' | 'prove' } | { t: 'proved'; proof: PlonkProof; publicSignals: string[]; ms: number } | { t: 'error'; message: string };

export class ProverError extends Error {
  readonly code: 'asp' | 'tree' | 'prover';
  constructor(code: 'asp' | 'tree' | 'prover', message: string) {
    super(message);
    this.code = code;
    this.name = 'ProverError';
  }
}

const S = (x: bigint | number | string) => BigInt(x).toString();

/**
 * Private + public inputs of withdraw_main (classical, authKeyHash 0) or withdraw_pq_main (quantum: the note's and the
 * change note's one-time key hashes). Same layout as the devnet prover (apps/web/e2e/devnet-privacy.mjs).
 */
export function withdrawInput(req: ProofRequest & { authKeyHash?: string; newAuthKeyHash?: string }): Record<string, string | string[]> {
  const leaves = req.leaves.map((x) => BigInt(x));
  const labels = req.aspLabels.map((x) => BigInt(x));
  const ai = labels.indexOf(BigInt(req.label));
  if (ai < 0) throw new ProverError('asp', 'The pool’s approved list (ASP) does not include this money yet.');
  if (req.leafIndex >= leaves.length) throw new ProverError('tree', 'The note is not in the pool tree.');
  const sp = merklePath(leaves, req.leafIndex);
  const ap = merklePath(labels, ai);
  return {
    withdrawnValue: S(req.withdrawn),
    stateRoot: S(sp.root),
    aspRoot: S(ap.root),
    context: S(req.context),
    authKeyHash: S(req.authKeyHash ?? 0),
    label: S(req.label),
    existingValue: S(req.value),
    existingNullifier: S(req.nullifier),
    existingSecret: S(req.secret),
    newNullifier: S(req.changeNullifier),
    newSecret: S(req.changeSecret),
    newAuthKeyHash: S(req.newAuthKeyHash ?? 0),
    skipChange: req.skipChange ? '1' : '0',
    statePathElements: sp.elements.map(S),
    statePathIndices: sp.indices.map(S),
    aspPathElements: ap.elements.map(S),
    aspPathIndices: ap.indices.map(S),
  };
}

export function ragequitInput(req: RagequitRequest): Record<string, string> {
  return { value: S(req.value), label: S(req.label), context: S(req.context), nullifier: S(req.nullifier), secret: S(req.secret) };
}

/** Threads for the curve: the machine's cores, capped (each holds its own copy of the curve's memory). */
export function proverThreads(): number {
  const n = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 2 : 2;
  return Math.max(1, Math.min(4, n));
}

const defaultWorker: WorkerFactory = () => {
  const f = privacyRuntime().proverWorker;
  if (!f) throw new ProverError('prover', 'This app has no proving worker set up.');
  return f();
};

/** One proof in a fresh worker. `onStep` reports download / prove. */
export function proveInWorker(keys: ProvingKeys, circuit: CircuitId, input: Record<string, string | string[]>, onStep: (s: 'download' | 'prove') => void = () => undefined, factory: WorkerFactory = defaultWorker): Promise<{ proof: PlonkProof; publicSignals: string[]; ms: number }> {
  let w: ReturnType<WorkerFactory>;
  try {
    w = factory();
  } catch (e) {
    return Promise.reject(e instanceof ProverError ? e : new ProverError('prover', `The proving worker could not start (${(e as Error)?.message ?? e}).`));
  }
  return new Promise((resolve, reject) => {
    const end = () => w.terminate();
    w.onmessage = (ev: MessageEvent<ProveMsg>) => {
      const m = ev.data;
      if (m.t === 'progress') return onStep(m.step);
      end();
      if (m.t === 'error') reject(new ProverError('prover', `Making the proof on this device failed: ${m.message}`));
      else resolve({ proof: m.proof, publicSignals: m.publicSignals, ms: m.ms });
    };
    w.onerror = (ev: ErrorEvent) => {
      end();
      reject(new ProverError('prover', `The proving worker stopped (${ev.message || 'out of memory or blocked'}).`));
    };
    w.postMessage({ circuit, input, files: circuitFiles(keys, circuit), threads: proverThreads() } satisfies ProveJob);
  });
}

export { TREE_DEPTH };
