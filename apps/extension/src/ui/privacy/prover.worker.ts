/// <reference lib="webworker" />
/**
 * Privacy prover for the extension: one PLONK proof per worker, the same steps as the web app's worker
 * (@omega/privacy proverWorker.ts: pinned download of the circuit wasm, zkey and verification key, prove, check the
 * proof against the pinned key). The page starts a fresh worker per proof and terminates it afterwards, so the note's
 * secrets never outlive the job and never leave this device.
 *
 * One curve thread only. ffjavascript's helper threads never answered inside an extension worker (the proof hung
 * forever in Chromium; found by e2e/proveSelfTest.mjs), while the single-threaded curve proves a ragequit in about a
 * second. No helper-thread script is shipped or loaded.
 *
 * The circuit wasm is read from the extension's own files (circuits.ts), so no code is ever downloaded; the proving
 * and verification keys are data, downloaded and checked against the pinned key list.
 */
import * as snarkjs from 'snarkjs';
import { buildBn128 } from 'ffjavascript';
import { runProveJob, type ProveJob, type ProveMsg } from '@omega/privacy';
import { bundledCircuitFetch } from './circuits.ts';

const post = (m: ProveMsg) => (self as unknown as Worker).postMessage(m);

async function setupCurve(): Promise<void> {
  const g = globalThis as unknown as { curve_bn128?: unknown };
  if (g.curve_bn128) return;
  g.curve_bn128 = await buildBn128(true);
}

// The same base the page uses (setup.ts privacyBuild: remoteKeysBase adds the trailing slash).
const rawBase = typeof __OMEGA_BUILD__ !== 'undefined' ? (__OMEGA_BUILD__.privacy?.keysBase ?? '') : '';
const keysBase = rawBase && !rawBase.endsWith('/') ? `${rawBase}/` : rawBase;
const fetchFn = bundledCircuitFetch(keysBase);

self.onmessage = (ev: MessageEvent<ProveJob>) => void runProveJob(ev.data, { plonk: snarkjs.plonk as never, setupCurve, fetchFn }, post);
