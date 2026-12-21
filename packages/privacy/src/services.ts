/**
 * Services for shielded actions: the relayer (services/relayer: quote, jobs), the ASP's published label set
 * (GET /v1/asp, served by the relayer on live networks or the devnet stand-in), and on the LOCAL DEVNET ONLY the prover
 * process (same circuit, zkey and wasm as contracts/test/privacy/scripts/shielded-prover.cjs). Devnet URLs come from
 * /devnet.json (127.0.0.1 / localhost only); live URLs from build-time env (config.ts serviceUrl, https only).
 *
 * The devnet prover request contains note secrets: that prover is a process on this computer. Live networks prove in
 * this browser (prover.ts): no secret is ever sent to a service.
 */
import { z } from 'zod';
import type { Address } from 'viem';
import type { PlonkProof, ProofRequest, RagequitRequest, RelayerJobBody } from './actions.ts';

const dec = z.string().regex(/^\d{1,78}$/);
/** PLONK proof: 24 decimal words (uint256[24], snarkjs plonk.exportSolidityCallData order). */
const proofOf = (signals: number) => z.object({ proof: z.array(dec).length(24), publicSignals: z.array(dec).length(signals) }).strict();
const ProofResponse = proofOf(6);
/** Ragequit proof (circuit revision 2): [commitment, nullifierHash, value, label, context]. */
const RagequitProofResponse = proofOf(5);
const AspResponse = z.object({ pool: z.string(), root: dec, labels: z.array(dec).max(100_000), policy: z.string().max(200) }).strict();
const QuoteResponse = z.object({ quoteId: z.string().uuid(), chainId: z.number(), pool: z.string(), minFee: dec, actionMinFee: dec.optional(), feeRecipient: z.string().regex(/^0x[0-9a-fA-F]{40}$/), processor: z.string().regex(/^0x[0-9a-fA-F]{40}$/), expiresAt: z.string(), maturity: z.union([z.literal('local-prototype'), z.literal('live')]) }).passthrough();
const JobResponse = z.object({ jobId: z.string(), status: z.literal('submitted'), txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) }).passthrough();
const ErrResponse = z.object({ error: z.object({ code: z.string().max(60), message: z.string().max(400) }).passthrough() }).passthrough();

// Plain fields, no constructor parameter properties: Node's type stripping (the e2e scripts import this) rejects them.
export class ServiceError extends Error {
  readonly service: 'prover' | 'asp' | 'relayer';
  readonly code: string;
  constructor(service: 'prover' | 'asp' | 'relayer', code: string, message: string) {
    super(message);
    this.service = service;
    this.code = code;
    this.name = 'ServiceError';
  }
}

async function call(service: ServiceError['service'], url: string, init?: RequestInit, timeoutMs = 120_000): Promise<unknown> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  let r: Response;
  try {
    r = await fetch(url, { ...init, signal: ctl.signal, cache: 'no-store', credentials: 'omit' });
  } catch (e) {
    const local = /^http:\/\/(127\.0\.0\.1|localhost)/.test(url);
    throw new ServiceError(service, 'unreachable', `The ${local ? 'local ' : ''}${service === 'asp' ? 'pool approval service (ASP)' : service} at ${new URL(url).origin} did not answer (${(e as Error).name === 'AbortError' ? 'timeout' : 'connection failed'}).${local ? ' Is the devnet running?' : ''}`);
  } finally {
    clearTimeout(t);
  }
  const text = await r.text();
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    throw new ServiceError(service, 'bad_response', `The ${service} returned something that is not JSON (HTTP ${r.status}).`);
  }
  if (!r.ok) {
    const e = ErrResponse.safeParse(j);
    throw new ServiceError(service, e.success ? e.data.error.code : `http_${r.status}`, e.success ? e.data.error.message : `HTTP ${r.status}`);
  }
  return j;
}

export async function prove(proverUrl: string, req: ProofRequest): Promise<{ proof: PlonkProof; publicSignals: string[] }> {
  const j = await call('prover', `${proverUrl}/v1/prove`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(req) }, 180_000);
  const p = ProofResponse.safeParse(j);
  if (!p.success) throw new ServiceError('prover', 'bad_response', 'The prover answered with a malformed proof.');
  return p.data;
}

/** Ragequit proof from the local prover (same endpoint, circuit ragequit_main). The request contains the note's secrets. */
export async function proveRagequit(proverUrl: string, req: RagequitRequest): Promise<{ proof: PlonkProof; publicSignals: string[] }> {
  const j = await call('prover', `${proverUrl}/v1/prove`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(req) }, 120_000);
  const p = RagequitProofResponse.safeParse(j);
  if (!p.success) throw new ServiceError('prover', 'bad_response', 'The prover answered with a malformed proof.');
  return p.data;
}

export async function aspLabels(aspUrl: string, pool: Address): Promise<{ root: bigint; labels: bigint[]; policy: string }> {
  const j = await call('asp', `${aspUrl}/v1/asp?pool=${pool}`, undefined, 15_000);
  const p = AspResponse.safeParse(j);
  if (!p.success) throw new ServiceError('asp', 'bad_response', 'The ASP answered with a malformed label set.');
  return { root: BigInt(p.data.root), labels: p.data.labels.map((x) => BigInt(x)), policy: p.data.policy };
}

export type RelayQuote = z.infer<typeof QuoteResponse>;

export async function relayQuote(relayerUrl: string, pool: Address): Promise<RelayQuote> {
  const j = await call('relayer', `${relayerUrl}/v1/quote?pool=${pool}`, undefined, 15_000);
  const p = QuoteResponse.safeParse(j);
  if (!p.success) throw new ServiceError('relayer', 'bad_response', 'The relayer answered with a malformed quote.');
  return p.data;
}

/** POST /v1/jobs. `token` null = public relayer (no Authorization header). */
export async function relaySubmit(relayerUrl: string, token: string | null, body: RelayerJobBody, idempotencyKey: string): Promise<{ jobId: string; txHash: `0x${string}` }> {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'idempotency-key': idempotencyKey };
  if (token) headers.authorization = `Bearer ${token}`;
  const j = await call('relayer', `${relayerUrl}/v1/jobs`, { method: 'POST', headers, body: JSON.stringify(body) }, 90_000);
  const p = JobResponse.safeParse(j);
  if (!p.success) throw new ServiceError('relayer', 'bad_response', 'The relayer answered without a transaction hash.');
  return { jobId: p.data.jobId, txHash: p.data.txHash as `0x${string}` };
}

export const RELAYER_ERROR_TEXT: Record<string, string> = {
  simulation_failed: 'The relayer test-ran it and it would fail. Nothing was sent and your money wasn’t spent.',
  fee_not_bound: 'The proof doesn’t match this exact request. Nothing was sent.',
  adapter_not_allowed: 'The relayer won’t send to this contract.',
  replay: 'This money is already being sent.',
  nullifier_spent: 'This money was already spent (its nullifier is used).',
  quote_expired: 'The relayer’s price expired. Get a new price and try again.',
  chain_refused: 'The relayer does not serve this network.',
  rate_limited: 'Too many requests. Wait a minute.',
  relay_balance_low: 'The relayer is out of gas money right now. Try again later, or send it from your own wallet.',
  asp_root_stale: 'The pool’s approved list changed while you were proving. Prove again (nothing was sent).',
  tx_reverted: 'The relayer’s transaction failed on chain. Your money was not spent.',
  recently_reverted: 'The last try for this money failed on chain, so the relayer is waiting a few minutes before it sends it again. Your money was not spent. Make a new request (for example with a later deadline) and try again later, or send it from your own wallet.',
  gas_price_too_high: 'Network fees are unusually high, so the relayer is pausing. Try again later.',
  spend_cap_reached: 'The relayer reached its hourly limit. Try again later, or send it from your own wallet.',
  gas_limit_too_high: 'This transaction needs more gas than the relayer allows. Send it from your own wallet instead.',
  pool_not_allowed: 'The relayer does not serve this pool. Send it from your own wallet instead.',
  unauthenticated: 'The relayer asked for an access token. Send it from your own wallet instead.',
  deadline_too_soon: 'The swap deadline is too close. Pick a later deadline and try again.',
  fee_below_network_cost: 'Network fees went up since the price was quoted. Get a new price and try again.',
  revert_budget: 'Your recent relayed transactions failed on chain. Try again later, or send it from your own wallet.',
};
