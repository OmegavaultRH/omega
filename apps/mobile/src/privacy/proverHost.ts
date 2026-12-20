/**
 * The phone's privacy prover, seen by the shared code (@omega/privacy proveInWorker) as a worker: one job in, progress
 * and one answer out, then terminate. Behind it:
 *   1. the key files of the job's circuit are made ready on the phone (keyCache.ts: bundled circuit program, proving
 *      and verification keys downloaded once and checked against the pinned key list);
 *   2. a fresh hidden prover page is opened (ProverWebView.tsx) and the job is handed to it (proverProtocol.ts);
 *   3. the page proves with snarkjs and checks the proof against the pinned verification key; its answer is parsed
 *      strictly and passed on; the page is closed right after, so the note's secrets do not outlive the job.
 * One job at a time (the page is a single WebView). Nothing is logged.
 */
import type { ProveJob, ProveMsg, ProverWorker, ProvingKeys } from '@omega/privacy';
import type { KeyCache } from './keyCache';
import { parsePageMessage, proveScript, toProveMsg, type PageMessage } from './proverProtocol';

/** The hidden WebView, as the host drives it (ProverWebView.tsx; tests use snarkjs in Node behind the same calls). */
export interface ProverPage {
  /** Open a fresh page. `onRaw` gets every message the page posts (unparsed); `onGone` when the page process stops. */
  open(onRaw: (raw: unknown) => void, onGone: (reason: string) => void): void;
  /** Run a script in the page (proverProtocol.ts proveScript). */
  inject(script: string): void;
  /** Close the page (its memory, and the job's inputs with it, are released). */
  close(): void;
}

export interface HostDeps {
  cache: KeyCache;
  keys: () => ProvingKeys;
  page: ProverPage;
  /** Waits (ms). Defaults: the page must say ready within 30 s and answer within 10 min. */
  readyTimeoutMs?: number;
  jobTimeoutMs?: number;
}

let queue: Promise<unknown> = Promise.resolve();
let seq = 0;

/** A worker for @omega/privacy setPrivacyRuntime({ proverWorker }). */
export function phoneProverWorker(d: HostDeps): ProverWorker {
  let ended = false;
  let closePage: (() => void) | null = null;
  const w = {
    onmessage: null as ((ev: { data: ProveMsg }) => void) | null,
    onerror: null as ((ev: { message: string }) => void) | null,
    postMessage(job: ProveJob) {
      const run = queue.then(() => (ended ? undefined : runJob(job)));
      queue = run.catch(() => undefined);
    },
    terminate() {
      ended = true;
      closePage?.();
    },
  };
  const emit = (m: ProveMsg) => {
    if (!ended) w.onmessage?.({ data: m });
  };

  async function runJob(job: ProveJob): Promise<void> {
    const keys = d.keys();
    emit({ t: 'progress', step: 'download' });
    let files: ProveJob['files'];
    try {
      const want = keys.manifest.circuits[job.circuit];
      if (!want || job.files.wasm.sha256 !== want.wasm.sha256 || job.files.zkey.sha256 !== want.zkey.sha256 || job.files.vkey.sha256 !== want.vkey.sha256) throw new Error('the job names other key files than the pinned key list');
      files = await d.cache.ensureCircuit(keys, job.circuit);
    } catch (e) {
      return emit({ t: 'error', message: String((e as Error)?.message ?? e).slice(0, 300) });
    }
    if (ended) return;
    const id = `j${Date.now().toString(36)}${(seq++).toString(36)}`;
    await new Promise<void>((resolve) => {
      let done = false;
      let ready = false;
      const finish = (m?: ProveMsg) => {
        if (done) return;
        done = true;
        clearTimeout(readyTimer);
        clearTimeout(jobTimer);
        d.page.close();
        closePage = null;
        if (m) emit(m);
        resolve();
      };
      closePage = () => finish();
      const readyTimer = setTimeout(() => !ready && finish({ t: 'error', message: 'the prover page did not start' }), d.readyTimeoutMs ?? 30_000);
      let jobTimer: ReturnType<typeof setTimeout> | undefined;
      const onMsg = (m: PageMessage) => {
        if (m.t === 'ready') {
          if (ready) return;
          ready = true;
          clearTimeout(readyTimer);
          jobTimer = setTimeout(() => finish({ t: 'error', message: 'the proof took too long and was stopped' }), d.jobTimeoutMs ?? 600_000);
          try {
            d.page.inject(proveScript(id, { ...job, files, threads: 1 }));
          } catch (e) {
            finish({ t: 'error', message: String((e as Error)?.message ?? e) });
          }
          return;
        }
        if (m.t === 'error' && m.id === undefined && !ready) return finish(toProveMsg(m));
        if (m.id !== id) return;
        if (m.t === 'progress') {
          if (m.step === 'prove') emit(toProveMsg(m));
          return;
        }
        if (m.t === 'error') {
          // A key file the page found damaged is deleted, so the next try downloads it again.
          const bad = /keys\/([a-z_]{3,40}\.[0-9a-f]{16}\.(?:wasm|zkey|vkey\.json))/.exec(m.message);
          if (bad && /fingerprint/.test(m.message)) void d.cache.forget(bad[1]!);
        }
        finish(toProveMsg(m));
      };
      try {
        d.page.open(
          (raw) => {
            const m = parsePageMessage(raw);
            if (m) onMsg(m);
          },
          (reason) => finish({ t: 'error', message: `the prover page stopped (${reason})` }),
        );
      } catch (e) {
        finish({ t: 'error', message: String((e as Error)?.message ?? e).slice(0, 300) });
      }
    });
  }

  return w as unknown as ProverWorker;
}
