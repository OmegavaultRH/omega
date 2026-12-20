/**
 * The privacy prover page: the script of the hidden WebView that makes privacy-pool proofs on the phone
 * (src/privacy/ProverWebView.tsx). Hermes, the app's JavaScript engine, has no WebAssembly; the phone's own web engine
 * (WKWebView on iOS, Android System WebView) has, so the proof runs there, with the same shared code as the web app and
 * the extension (@omega/privacy runProveJob: every file checked against its pinned sha256, PLONK with snarkjs, the proof
 * checked against the pinned verification key before it is returned).
 *
 * Bundled with snarkjs into one HTML file by scripts/build-prover-page.mjs (src/privacy/proverPage.generated.ts). The
 * page has no network: it reads only files next to it in the app's own storage (the circuit programs copied from the
 * app bundle and the proving keys the app downloaded and checked), and its content security policy allows nothing else.
 *
 * One job per page: the app opens the page for a proof and closes it right after, so the note's secrets (the circuit's
 * private inputs) live only for that job. Nothing here logs anything.
 */
import * as snarkjs from 'snarkjs';
import { buildBn128 } from 'ffjavascript';
import { sha256 } from '@noble/hashes/sha2.js';
import { runProveJob } from '../../../../../packages/privacy/src/proverWorker.ts';
import type { ProveJob, ProveMsg } from '../../../../../packages/privacy/src/prover.ts';

type Out = ({ t: 'ready' } | ProveMsg) & { id?: string };

declare global {
  interface Window {
    ReactNativeWebView?: { postMessage(s: string): void };
    /** Desktop test harness (Chromium): receives the same messages as the app. */
    __omegaProverOut?: (s: string) => void;
    __omegaProver?: (json: string) => void;
  }
}

const post = (m: Out) => {
  const s = JSON.stringify(m);
  if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(s);
  else window.__omegaProverOut?.(s);
};

// Some engines hide crypto.subtle on file:// pages. The fallback hashes with @noble/hashes (same result).
if (!globalThis.crypto?.subtle?.digest) {
  const subtle = {
    digest: async (alg: string, data: ArrayBufferView | ArrayBuffer) => {
      if (String(alg).toUpperCase() !== 'SHA-256') throw new Error('only SHA-256');
      const u8 = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      return sha256(u8).buffer;
    },
  };
  try {
    Object.defineProperty(globalThis.crypto, 'subtle', { value: subtle, configurable: true });
  } catch {
    /* the job then fails with a clear error from runProveJob */
  }
}

/** Only the files the app put next to this page: keys/<circuit>.<hash16>.(wasm|zkey|vkey.json). */
const LOCAL_FILE = /^keys\/[a-z_]{3,40}\.[0-9a-f]{16}\.(wasm|zkey|vkey\.json)$/;

/** fetch for runProveJob: reads a local file with XMLHttpRequest (fetch() does not read file:// URLs in WebKit). */
const localFetch = ((url: string) =>
  new Promise<Response>((resolve, reject) => {
    const u = String(url);
    if (!LOCAL_FILE.test(u)) return reject(new Error('the prover page reads only its own key files'));
    const x = new XMLHttpRequest();
    x.open('GET', u, true);
    x.responseType = 'arraybuffer';
    x.onload = () => {
      const ok = (x.status === 0 || x.status === 200) && x.response instanceof ArrayBuffer;
      resolve(ok ? new Response(x.response as ArrayBuffer, { status: 200 }) : new Response(null, { status: x.status || 404 }));
    };
    x.onerror = () => reject(new Error(`could not read ${u}`));
    x.send();
  })) as unknown as typeof fetch;

async function setupCurve(): Promise<void> {
  // One curve thread: helper threads are not available in every WebView. snarkjs reuses this curve.
  const g = globalThis as unknown as { curve_bn128?: unknown };
  if (g.curve_bn128) return;
  g.curve_bn128 = await buildBn128(true);
}

let used = false;
window.__omegaProver = (json: string) => {
  let msg: { t?: unknown; id?: unknown; job?: ProveJob };
  try {
    msg = JSON.parse(json) as typeof msg;
  } catch {
    return post({ t: 'error', message: 'unreadable request' });
  }
  const id = typeof msg.id === 'string' ? msg.id.slice(0, 40) : '';
  if (msg.t !== 'prove' || !msg.job) return post({ t: 'error', id, message: 'unknown request' });
  if (used) return post({ t: 'error', id, message: 'this prover page already ran a job' });
  used = true;
  void runProveJob(msg.job, { plonk: snarkjs.plonk as never, setupCurve, fetchFn: localFetch }, (m) => post({ ...m, id }));
};

post({ t: 'ready' });
