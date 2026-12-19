/**
 * What differs between the apps that run shielded actions: how a pool call is analysed for the review (each app has
 * its own address book and contract labels) and how a proving worker is started (each bundler emits its own worker
 * file). The app sets both once at start-up; until then the analysis uses the shared analyzer with no address book,
 * and proving refuses to start.
 */
import { analyzeTransaction, type AnalysisReport, type PrivacyKnownAddresses } from '@omega/security';
import type { Address, Hex } from 'viem';

export type PoolCallAnalyzer = (tx: { from: Address; to: Address; data: Hex; value: bigint }, opts: { chainId: number; now: number; privacy?: PrivacyKnownAddresses }) => AnalysisReport;

/** A dedicated worker that runs one proof (see prover.ts ProveJob / ProveMsg). */
export type ProverWorker = Pick<Worker, 'postMessage' | 'terminate' | 'onmessage' | 'onerror'>;
export type WorkerFactory = () => ProverWorker;

export interface PrivacyRuntime {
  analyze: PoolCallAnalyzer;
  proverWorker: WorkerFactory | null;
}

const defaultAnalyze: PoolCallAnalyzer = (tx, o) => analyzeTransaction(tx, { chainId: o.chainId, now: o.now, ...(o.privacy ? { privacy: o.privacy } : {}) });

const runtime: PrivacyRuntime = { analyze: defaultAnalyze, proverWorker: null };

export function setPrivacyRuntime(r: Partial<PrivacyRuntime>): void {
  if (r.analyze) runtime.analyze = r.analyze;
  if (r.proverWorker !== undefined) runtime.proverWorker = r.proverWorker;
}

export function privacyRuntime(): Readonly<PrivacyRuntime> {
  return runtime;
}
