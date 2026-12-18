/**
 * The built-in wallet's write path: nonce, gas, EIP-1559 fees and eth_sendRawTransaction over the chain's public RPC.
 * Same rules as the extension wallet (apps/extension/src/shared/walletRpc.ts):
 *  - the endpoint must answer eth_chainId with the expected chain before anything is sent;
 *  - writes are never retried automatically;
 *  - the fee is filled after the user approved to/value/data, so a lying endpoint must not set it freely: tips above
 *    MAX_TIP_WEI are clamped, base fees above MAX_BASE_FEE_WEI refuse, and the caller never signs above the maximum
 *    network fee the user approved.
 */
import { explainRevert } from '@omega/chain';
import { WalletError } from './keystore.ts';

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal; credentials?: RequestCredentials }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export class RpcError extends Error {
  constructor(readonly rpcCode: number, message: string, readonly data?: unknown) {
    super(message);
  }
}

export class WalletRpc {
  private verified = false;
  private n = 0;
  constructor(readonly url: string, readonly chainId: number, private readonly fetchImpl: FetchLike = (u, i) => fetch(u, i), private readonly timeoutMs = 20_000) {}

  private async raw(method: string, params: unknown[]): Promise<unknown> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    let res;
    try {
      res = await this.fetchImpl(this.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++this.n, method, params }), signal: ctl.signal, credentials: 'omit' });
    } catch {
      throw new WalletError('internal', 'The network could not be reached.');
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) throw new WalletError('internal', `The network answered HTTP ${res.status}.`);
    const body = (await res.json()) as { result?: unknown; error?: { code?: number; message?: string; data?: unknown } };
    if (body.error) throw new RpcError(Number(body.error.code ?? -32603), String(body.error.message ?? 'rpc error').slice(0, 200), body.error.data);
    return body.result;
  }

  async call<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
    if (!this.verified) {
      const id = await this.raw('eth_chainId', []);
      const actual = typeof id === 'string' && /^0x[0-9a-fA-F]+$/.test(id) ? Number(BigInt(id)) : NaN;
      if (actual !== this.chainId) throw new WalletError('internal', `The network endpoint reports chain ${actual}, expected ${this.chainId}. Nothing was sent.`);
      this.verified = true;
    }
    return (await this.raw(method, params)) as T;
  }
}

export interface FilledTx {
  chainId: number;
  nonce: number;
  gas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

const MAX_GAS = 30_000_000n;
export const MAX_TIP_WEI = 10_000_000_000n;
export const MAX_BASE_FEE_WEI = 10_000_000_000_000n;

/** Nonce ('pending'), gas (estimate +20 %, or the caller's limit), EIP-1559 fees (2×base + tip). */
export async function fillTx(rpc: WalletRpc, tx: { from: string; to: string; data: string; value: bigint; gas?: bigint }): Promise<FilledTx> {
  const hexv = `0x${tx.value.toString(16)}`;
  // One round trip: nonce, base fee, tip and the gas estimate are independent reads (the approval sheet waits on this).
  const estimate = tx.gas !== undefined
    ? Promise.resolve(undefined)
    : rpc.call<string>('eth_estimateGas', [{ from: tx.from, to: tx.to, data: tx.data, value: hexv }]).catch((e: unknown) => {
        if (e instanceof RpcError) {
          const t = explainRevert(e);
          throw new WalletError('conflict', t?.message ?? 'This transaction would fail, so nothing was sent.', t?.detail ?? e.message);
        }
        throw e;
      });
  const [nonceHex, block, tipHex, est] = await Promise.all([
    rpc.call<string>('eth_getTransactionCount', [tx.from, 'pending']),
    rpc.call<{ baseFeePerGas?: string } | null>('eth_getBlockByNumber', ['latest', false]),
    rpc.call<string>('eth_maxPriorityFeePerGas', []).catch(() => '0x3b9aca00'),
    estimate,
  ]);
  const gas = tx.gas ?? (BigInt(est!) * 12n) / 10n;
  if (gas <= 0n || gas > MAX_GAS) throw new WalletError('invalid_payload', 'The gas limit is out of range.');
  if (!block?.baseFeePerGas) throw new WalletError('internal', 'This network did not report an EIP-1559 base fee.');
  const base = BigInt(block.baseFeePerGas);
  if (base > MAX_BASE_FEE_WEI) throw new WalletError('internal', 'The network reported an implausible fee. Nothing was sent.');
  const tipRaw = BigInt(tipHex);
  const tip = tipRaw < 0n ? 0n : tipRaw > MAX_TIP_WEI ? MAX_TIP_WEI : tipRaw;
  return { chainId: rpc.chainId, nonce: Number(BigInt(nonceHex)), gas, maxPriorityFeePerGas: tip, maxFeePerGas: base * 2n + tip };
}
