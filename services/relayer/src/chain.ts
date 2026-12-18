/**
 * Chain access for the relay, two implementations of `RelayerChain`:
 * - `anvilChain` (RELAYER_MODE=anvil, default): local anvil 31337 only; submission uses `eth_sendTransaction` from an
 *   anvil UNLOCKED dev account, so the service holds no private key at all.
 * - `liveChain` (RELAYER_MODE=live): any RPC whose eth_chainId equals the one configured chain id; transactions are
 *   signed locally by the `Wallet` (wallet.ts) and sent raw.
 */
import { createPublicClient, encodeFunctionData, http, type Hex, type PublicClient } from 'viem';
import type { Withdrawal } from './context.ts';
import type { Receipt, Wallet } from './wallet.ts';

export const POOL_ABI = [
  {
    type: 'function',
    name: 'withdraw',
    stateMutability: 'nonpayable',
    inputs: [
      {
        name: 'w',
        type: 'tuple',
        components: [
          { name: 'processor', type: 'address' },
          { name: 'recipient', type: 'address' },
          { name: 'feeRecipient', type: 'address' },
          { name: 'relayFee', type: 'uint256' },
          { name: 'data', type: 'bytes' },
        ],
      },
      { name: 'proof', type: 'uint256[24]' },
      { name: 'pub', type: 'uint256[6]' },
    ],
    outputs: [],
  },
  { type: 'function', name: 'SCOPE', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'aspRoot', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'spentNullifiers', stateMutability: 'view', inputs: [{ type: 'uint256' }], outputs: [{ type: 'bool' }] },
] as const;

/** PLONK proof: uint256[24] in snarkjs plonk.exportSolidityCallData order. */
export type PlonkProof = readonly bigint[];

export type PublicSignals = readonly [bigint, bigint, bigint, bigint, bigint, bigint];

export interface RelayerChain {
  /** eth_chainId of the RPC. */
  chainId(): Promise<number>;
  /** true only when the node identifies as anvil (web3_clientVersion). */
  isAnvil(): Promise<boolean>;
  poolScope(pool: `0x${string}`): Promise<bigint>;
  isSpent(pool: `0x${string}`, nullifierHash: bigint): Promise<boolean>;
  simulate(tx: { from: `0x${string}`; to: `0x${string}`; data: Hex }): Promise<{ ok: true } | { ok: false; reason: string }>;
  send(tx: { from: `0x${string}`; to: `0x${string}`; data: Hex }): Promise<Hex>;
  /**
   * OmegaFeeConfig.feeBps(product), read live (docs/economics/fees.md). Optional: without a fee config the quote shows
   * the Omega fee as unavailable. Never trusted for safety: the adapters enforce the rate on chain.
   */
  feeBps?(feeConfig: `0x${string}`, product: Hex): Promise<number>;
  /** Live mode: wait for the receipt of a sent job (bounded by the wallet's receipt timeout). */
  waitForReceipt?(hash: Hex): Promise<Receipt>;
  /** Current on-chain ASP root of a pool (withdrawals must prove against exactly this root). */
  aspRoot?(pool: `0x${string}`): Promise<bigint>;
  /** Live mode: receipt of a sent job if mined, else null (never waits). Used to reconcile pending jobs. */
  receiptOf?(hash: Hex): Promise<Receipt | null>;
  /** Live mode: base fee of the latest block (gas-indexed relay fee). */
  baseFee?(): Promise<bigint>;
  /** Live mode: eth_estimateGas of the job from the relay signer (gas-indexed relay fee). */
  estimateGas?(tx: { from: `0x${string}`; to: `0x${string}`; data: Hex }): Promise<bigint>;
}

export const FEE_CONFIG_ABI = [
  { type: 'function', name: 'feeBps', stateMutability: 'view', inputs: [{ name: 'product', type: 'bytes32' }], outputs: [{ type: 'uint16' }] },
] as const;

export function encodeWithdraw(w: Withdrawal, proof: PlonkProof, pub: PublicSignals): Hex {
  if (proof.length !== 24) throw new Error('a PLONK proof has 24 words');
  return encodeFunctionData({
    abi: POOL_ABI,
    functionName: 'withdraw',
    args: [
      w,
      [...proof] as unknown as readonly [bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint],
      [...pub] as [bigint, bigint, bigint, bigint, bigint, bigint],
    ],
  });
}

export function anvilChain(rpcUrl: string): RelayerChain {
  const u = new URL(rpcUrl);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) throw new Error('anvil mode only talks to a local anvil RPC');
  const client = createPublicClient({ transport: http(rpcUrl, { timeout: 15_000, retryCount: 0 }) }) as PublicClient;
  const scopes = new Map<string, bigint>();
  return {
    chainId: () => client.getChainId(),
    async isAnvil() {
      const v = await client.request({ method: 'web3_clientVersion' as never }).catch(() => '');
      return typeof v === 'string' && v.toLowerCase().startsWith('anvil');
    },
    async poolScope(pool) {
      const k = pool.toLowerCase();
      const hit = scopes.get(k);
      if (hit !== undefined) return hit;
      const s = await client.readContract({ address: pool, abi: POOL_ABI, functionName: 'SCOPE' });
      scopes.set(k, s);
      return s;
    },
    isSpent: (pool, n) => client.readContract({ address: pool, abi: POOL_ABI, functionName: 'spentNullifiers', args: [n] }),
    async simulate(tx) {
      try {
        await client.call({ account: tx.from, to: tx.to, data: tx.data });
        return { ok: true };
      } catch (e) {
        const m = (e as { shortMessage?: string; message?: string }).shortMessage ?? (e as Error).message ?? 'reverted';
        return { ok: false, reason: m.slice(0, 200) };
      }
    },
    async send(tx) {
      return (await client.request({ method: 'eth_sendTransaction' as never, params: [{ from: tx.from, to: tx.to, data: tx.data }] as never })) as Hex;
    },
    async feeBps(feeConfig, product) {
      return Number(await client.readContract({ address: feeConfig, abi: FEE_CONFIG_ABI, functionName: 'feeBps', args: [product] }));
    },
  };
}

/** RPC client for live mode. Any http(s) URL; the chain id is checked against the configured one by the caller. */
export function liveClient(rpcUrl: string): PublicClient {
  const u = new URL(rpcUrl);
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('RELAYER_RPC_URL must be http(s)');
  return createPublicClient({ transport: http(rpcUrl, { timeout: 20_000, retryCount: 1 }) }) as PublicClient;
}

export function liveChain(client: PublicClient, wallet: Wallet): RelayerChain {
  const scopes = new Map<string, bigint>();
  return {
    chainId: () => client.getChainId(),
    isAnvil: async () => false,
    async poolScope(pool) {
      const k = pool.toLowerCase();
      const hit = scopes.get(k);
      if (hit !== undefined) return hit;
      const s = await client.readContract({ address: pool, abi: POOL_ABI, functionName: 'SCOPE' });
      scopes.set(k, s);
      return s;
    },
    isSpent: (pool, n) => client.readContract({ address: pool, abi: POOL_ABI, functionName: 'spentNullifiers', args: [n] }),
    async simulate(tx) {
      try {
        await client.call({ account: tx.from, to: tx.to, data: tx.data });
        return { ok: true };
      } catch (e) {
        const m = (e as { shortMessage?: string; message?: string }).shortMessage ?? (e as Error).message ?? 'reverted';
        return { ok: false, reason: m.slice(0, 200) };
      }
    },
    async send(tx) {
      if (tx.from.toLowerCase() !== wallet.address.toLowerCase()) throw new Error('sender is not the signer');
      return wallet.sendTx({ to: tx.to, data: tx.data });
    },
    waitForReceipt: (hash) => wallet.waitReceipt(hash),
    receiptOf: (hash) => wallet.receiptOf(hash),
    baseFee: () => wallet.baseFee(),
    estimateGas: (tx) => wallet.estimateGas({ to: tx.to, data: tx.data }),
    aspRoot: (pool) => client.readContract({ address: pool, abi: POOL_ABI, functionName: 'aspRoot' }),
    async feeBps(feeConfig, product) {
      return Number(await client.readContract({ address: feeConfig, abi: FEE_CONFIG_ABI, functionName: 'feeBps', args: [product] }));
    },
  };
}
