/// <reference lib="webworker" />
/**
 * Ceremony worker: one Groth16 phase-2 contribution (snarkjs `zkey contribute`) per circuit, or a local
 * `zkey verify` (r1cs + ptau + the whole chain). The page creates a fresh worker for each job and terminates it when
 * the job ends, so the secret scalars and seeds never outlive the job. Nothing is written to storage.
 *
 * Threads: ffjavascript starts its helper threads from `data:` URLs, which this app's CSP (worker-src 'self')
 * blocks. The same thread code is served from this origin (public/ceremony/ff-thread-0.2.63.js, kept identical by
 * ceremony.test.ts) and `data:` worker URLs are redirected to it. With `threads: 1` the curve runs single-threaded.
 */
import * as snarkjs from 'snarkjs';
import { buildBn128 } from 'ffjavascript';
import { blake2b } from '@noble/hashes/blake2.js';
import { CSPRNG_BYTES, circuitEntropy, mixMaster } from '../ceremony/entropy.ts';
import { PTAU_BLAKE2B, toHex } from '../ceremony/protocol.ts';

const THREAD_URL = '/ceremony/ff-thread-0.2.63.js';

// snarkjs's `zkey verify` asks crypto.getRandomValues for ~95 KB at once (random linear combinations); browsers cap a
// single call at 65,536 bytes. Same CSPRNG, filled in chunks. Only inside this worker.
{
  const native = crypto.getRandomValues.bind(crypto);
  crypto.getRandomValues = (<T extends ArrayBufferView | null>(a: T): T => {
    if (!a || a.byteLength <= 65_536) return native(a as never) as T;
    const u8 = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    for (let o = 0; o < u8.length; o += 65_536) native(u8.subarray(o, Math.min(o + 65_536, u8.length)));
    return a;
  }) as typeof crypto.getRandomValues;
}
const post = (m: unknown, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(m, transfer);

export type CeremonyJob =
  | { op: 'contribute'; threads: number; name: string; keyboard: Uint8Array; inputs: { id: string; bytes: Uint8Array }[] }
  | { op: 'verify'; threads: number; ptau: Uint8Array; items: { id: string; r1cs: Uint8Array; zkey: Uint8Array }[] };

export type CeremonyMsg =
  | { t: 'progress'; circuit: string; step: string; index: number }
  | { t: 'contributed'; outputs: { id: string; bytes: Uint8Array; contributionHash: string; ms: number }[]; threads: number }
  | { t: 'verified'; ptauBlake2b: string; results: { id: string; ok: boolean; lines: string[]; ms: number }[]; threads: number }
  | { t: 'error'; message: string };

async function setupCurve(threads: number): Promise<number> {
  const g = globalThis as unknown as { curve_bn128?: unknown; Worker?: typeof Worker; navigator: WorkerNavigator };
  if (threads > 1 && typeof g.Worker === 'function') {
    const Native = g.Worker;
    g.Worker = class extends Native {
      constructor(url: string | URL, opts?: WorkerOptions) {
        super(typeof url === 'string' && url.startsWith('data:application/javascript;base64,') ? new URL(THREAD_URL, self.location.origin) : url, opts);
      }
    } as typeof Worker;
    Object.defineProperty(g.navigator, 'hardwareConcurrency', { value: threads, configurable: true });
    // buildBn128() without singleThread caches the curve in globalThis.curve_bn128; snarkjs then reuses it.
    await buildBn128(false);
    return threads;
  }
  g.curve_bn128 = await buildBn128(true);
  return 1;
}

function logger(circuit: string, index: number, lines?: string[]): snarkjs.Logger {
  const rec = (s: unknown[]) => {
    const line = s.map(String).join(' ');
    lines?.push(line);
    const m = /^(Applying key: \w+ Section|Same ratio check \w+|H Verification\(\w+\))/.exec(line);
    if (m) post({ t: 'progress', circuit, step: m[1]!, index });
  };
  return { info: (...a) => rec(a), warn: (...a) => rec(a), error: (...a) => rec(a), debug: (...a) => rec(a) };
}

async function contribute(job: Extract<CeremonyJob, { op: 'contribute' }>) {
  const threads = await setupCurve(job.threads);
  const csprng = crypto.getRandomValues(new Uint8Array(CSPRNG_BYTES));
  const master = mixMaster(csprng, job.keyboard);
  csprng.fill(0);
  job.keyboard.fill(0);
  const outputs: Extract<CeremonyMsg, { t: 'contributed' }>['outputs'] = [];
  try {
    for (let i = 0; i < job.inputs.length; i++) {
      const inp = job.inputs[i]!;
      post({ t: 'progress', circuit: inp.id, step: 'start', index: i });
      const fresh = crypto.getRandomValues(new Uint8Array(CSPRNG_BYTES));
      const entropy = circuitEntropy(master, fresh, i);
      fresh.fill(0);
      const out: snarkjs.MemFile = { type: 'mem' };
      const t0 = performance.now();
      const h = await snarkjs.zKey.contribute({ type: 'mem', data: inp.bytes }, out, job.name, entropy, logger(inp.id, i));
      if (!(h instanceof Uint8Array) || !out.data) throw new Error(`contribution to ${inp.id} failed`);
      outputs.push({ id: inp.id, bytes: out.data, contributionHash: toHex(h), ms: Math.round(performance.now() - t0) });
      post({ t: 'progress', circuit: inp.id, step: 'done', index: i });
    }
  } finally {
    master.fill(0);
  }
  post({ t: 'contributed', outputs, threads }, outputs.map((o) => o.bytes.buffer as ArrayBuffer));
}

async function verify(job: Extract<CeremonyJob, { op: 'verify' }>) {
  post({ t: 'progress', circuit: 'ptau', step: 'hash', index: 0 });
  const b2 = toHex(blake2b(job.ptau, { dkLen: 64 }));
  if (b2 !== PTAU_BLAKE2B) throw new Error(`phase-1 file blake2b ${b2.slice(0, 16)}… is not the published Hermez hash`);
  const threads = await setupCurve(job.threads);
  const results: Extract<CeremonyMsg, { t: 'verified' }>['results'] = [];
  for (let i = 0; i < job.items.length; i++) {
    const it = job.items[i]!;
    post({ t: 'progress', circuit: it.id, step: 'start', index: i });
    const lines: string[] = [];
    const t0 = performance.now();
    const ok = await snarkjs.zKey.verifyFromR1cs({ type: 'mem', data: it.r1cs }, { type: 'mem', data: job.ptau }, { type: 'mem', data: it.zkey }, logger(it.id, i, lines));
    results.push({ id: it.id, ok: ok === true, lines, ms: Math.round(performance.now() - t0) });
    post({ t: 'progress', circuit: it.id, step: 'done', index: i });
  }
  post({ t: 'verified', ptauBlake2b: b2, results, threads });
}

self.onmessage = (ev: MessageEvent<CeremonyJob>) => {
  const job = ev.data;
  (job.op === 'contribute' ? contribute(job) : verify(job)).catch((e: unknown) => post({ t: 'error', message: e instanceof Error ? e.message.slice(0, 300) : 'ceremony worker failed' }));
};
