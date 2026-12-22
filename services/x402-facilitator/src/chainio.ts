/**
 * What the facilitator needs from a chain, as a small interface (tests give in-memory chains), and the real one over
 * JSON-RPC with viem. The RPC URL may carry an API key: it is never logged, and errors that leave this module carry
 * only their kind, never the message viem builds (which includes the URL).
 */
import { createPublicClient, createWalletClient, defineChain, http, type Account, type Address, type Hex } from 'viem';
import { arbitrum, base, optimism, unichain } from 'viem/chains';
import type { ChainId } from './chains.ts';

export interface LogLite {
  address: Address;
  topics: readonly Hex[];
  data: Hex;
}

export interface ReceiptLite {
  status: 'success' | 'reverted';
  blockNumber: bigint;
  transactionHash: Hex;
  logs: readonly LogLite[];
}

/** An eth_call that reverted, with its revert data when the node returned it. */
export class CallReverted extends Error {
  readonly data: Hex | undefined;
  constructor(data: Hex | undefined) {
    super('execution reverted');
    this.name = 'CallReverted';
    this.data = data;
  }
}

/** A failure talking to the node (network, timeout, rate limit). Its message never holds the URL. */
export class RpcError extends Error {
  constructor(kind: string) {
    super(`rpc ${kind}`);
    this.name = 'RpcError';
  }
}

export interface ChainIO {
  readonly chainId: ChainId;
  /** Contract code at an address ('0x' or undefined: none). */
  getCode(address: Address): Promise<Hex | undefined>;
  /** eth_call at the latest block. Throws CallReverted on revert, RpcError on transport failures. */
  call(req: { to: Address; data: Hex; from?: Address }): Promise<Hex>;
  /** null when the node does not know the transaction (or it is not mined yet). */
  getTransactionReceipt(hash: Hex): Promise<ReceiptLite | null>;
  getBlockNumber(): Promise<bigint>;
  getBlockTimestamp(blockNumber: bigint): Promise<bigint>;
  /** The settlement account, when this chain can send. */
  readonly sender?: Address;
  /** Signs and broadcasts a transaction from the settlement account; returns its hash. */
  sendTransaction?(req: { to: Address; data: Hex }): Promise<Hex>;
  /** The receipt, or null when it is not mined within `timeoutMs`. */
  waitForReceipt(hash: Hex, timeoutMs: number): Promise<ReceiptLite | null>;
}

export const robinhoodChain = defineChain({
  id: 4663,
  name: 'Robinhood Chain',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: ['https://rpc.mainnet.chain.robinhood.com'] } },
});

const VIEM_CHAINS = { 8453: base, 4663: robinhoodChain, 42161: arbitrum, 10: optimism, 130: unichain } as const;

function revertData(e: unknown): Hex | undefined {
  let cur: unknown = e;
  for (let i = 0; i < 8 && cur && typeof cur === 'object'; i++) {
    const d = (cur as { data?: unknown }).data;
    if (typeof d === 'string' && /^0x[0-9a-fA-F]*$/.test(d)) return d as Hex;
    if (d && typeof d === 'object' && typeof (d as { data?: unknown }).data === 'string') return (d as { data: Hex }).data;
    cur = (cur as { cause?: unknown }).cause;
  }
  return undefined;
}

function isRevert(e: unknown): boolean {
  let cur: unknown = e;
  for (let i = 0; i < 8 && cur && typeof cur === 'object'; i++) {
    const name = (cur as { name?: unknown }).name;
    const code = (cur as { code?: unknown }).code;
    const msg = String((cur as { details?: unknown }).details ?? (cur as { shortMessage?: unknown }).shortMessage ?? '');
    if (name === 'ExecutionRevertedError' || name === 'CallExecutionError' && /revert/i.test(msg) || code === 3 || /execution reverted|revert/i.test(msg)) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

const kindOf = (e: unknown) => {
  const n = e instanceof Error ? e.name : 'unknown';
  return /Timeout/i.test(n) ? 'timeout' : /Http|Fetch|Rpc|Socket/i.test(n) ? 'unavailable' : 'error';
};

/** The real chain over JSON-RPC. `account`: the settlement account (a viem local account), or none (verify only). */
export function viemChainIO(chainId: ChainId, rpcUrl: string, account?: Account, opts: { timeoutMs?: number } = {}): ChainIO {
  const transport = http(rpcUrl, { timeout: opts.timeoutMs ?? 10_000, retryCount: 1 });
  const chain = VIEM_CHAINS[chainId];
  const pub = createPublicClient({ chain, transport });
  const wallet = account ? createWalletClient({ chain, transport, account }) : undefined;
  const wrap = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof CallReverted) throw e;
      throw new RpcError(kindOf(e));
    }
  };
  const lite = (r: { status: 'success' | 'reverted'; blockNumber: bigint; transactionHash: Hex; logs: readonly { address: Address; topics: readonly Hex[]; data: Hex }[] }): ReceiptLite => ({
    status: r.status,
    blockNumber: r.blockNumber,
    transactionHash: r.transactionHash,
    logs: r.logs.map((l) => ({ address: l.address, topics: [...l.topics], data: l.data })),
  });
  // One send at a time per chain, so the settlement account's nonces never collide.
  let sendQueue: Promise<unknown> = Promise.resolve();
  return {
    chainId,
    ...(account ? { sender: account.address } : {}),
    getCode: (address) => wrap(() => pub.getCode({ address })),
    call: (req) =>
      wrap(async () => {
        try {
          const r = await pub.call({ to: req.to, data: req.data, ...(req.from ? { account: req.from } : {}) });
          return (r.data ?? '0x') as Hex;
        } catch (e) {
          if (isRevert(e)) throw new CallReverted(revertData(e));
          throw e;
        }
      }),
    getTransactionReceipt: (hash) =>
      wrap(async () => {
        try {
          return lite(await pub.getTransactionReceipt({ hash }));
        } catch (e) {
          if ((e as { name?: string }).name === 'TransactionReceiptNotFoundError') return null;
          throw e;
        }
      }),
    getBlockNumber: () => wrap(() => pub.getBlockNumber({ cacheTime: 0 })),
    getBlockTimestamp: (blockNumber) => wrap(async () => (await pub.getBlock({ blockNumber })).timestamp),
    ...(wallet
      ? {
          sendTransaction: (req: { to: Address; data: Hex }) => {
            const next = sendQueue.then(() => wrap(() => wallet.sendTransaction({ to: req.to, data: req.data, chain, account: account! })));
            sendQueue = next.catch(() => undefined);
            return next;
          },
        }
      : {}),
    waitForReceipt: async (hash, timeoutMs) => {
      try {
        return lite(await pub.waitForTransactionReceipt({ hash, timeout: timeoutMs, pollingInterval: 500 }));
      } catch (e) {
        if ((e as { name?: string }).name === 'WaitForTransactionReceiptTimeoutError') return null;
        throw new RpcError(kindOf(e));
      }
    },
  };
}
