/**
 * Live signer: a local viem account that signs EIP-1559 transactions and sends them raw (`eth_sendRawTransaction`).
 *
 * - The key comes only from an env secret (`loadSignerKey`), is never logged or returned, and is removed from
 *   `process.env` once read. Only the derived ADDRESS is ever shown.
 * - One nonce counter per key, behind a mutex, so concurrent jobs (and the ASP postman when it shares the key) never
 *   reuse a nonce. After any send error the counter is re-read from the node (`pending`).
 * - Gas price cap (`maxGasPriceWei`): if the network's base fee is above it the send is refused; maxFeePerGas is
 *   clamped to it. Gas limit cap per transaction. Per-hour spend cap: worst-case cost (gas × maxFeePerGas) is
 *   reserved before sending and replaced by the actual cost (gasUsed × effectiveGasPrice) once the receipt arrives.
 * - The cap is kept per budget: relay jobs ('jobs', the default) and ASP root publication ('asp') each have their own,
 *   so job traffic can never use up what the postman needs when the two share one key (red team RT3-REL-03).
 */
import type { Hex, LocalAccount } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { registerSecret } from './log.ts';

export class WalletError extends Error {
  readonly code: 'gas_price_too_high' | 'spend_cap_reached' | 'gas_limit_too_high' | 'send_failed' | 'receipt_timeout';
  constructor(code: WalletError['code'], message: string) {
    super(message);
    this.name = 'WalletError';
    this.code = code;
  }
}

/** Reads a private key from `env[name]`, registers it with the log redactor and deletes it from the env. */
export function loadSignerKey(env: Record<string, string | undefined>, name: string): Hex {
  const raw = env[name];
  if (!raw) throw new Error(`missing secret ${name}`);
  delete env[name];
  const v = raw.trim();
  registerSecret(v);
  const hex = (/^0x/i.test(v) ? v : `0x${v}`).toLowerCase();
  // Never echo the value in the error.
  if (!/^0x[0-9a-f]{64}$/.test(hex)) throw new Error(`${name} is not a 32-byte hex private key`);
  registerSecret(hex);
  return hex as Hex;
}

/**
 * Addresses of the 20 accounts derived from the public "test test test test test test test test test test test junk"
 * mnemonic (anvil / hardhat dev accounts, m/44'/60'/0'/0/0..19). Their keys are published: live mode refuses them.
 */
export const WELL_KNOWN_DEV_ADDRESSES: readonly string[] = [
  '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266', '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
  '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC', '0x90F79bf6EB2c4f870365E785982E1f101E93b906',
  '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65', '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc',
  '0x976EA74026E726554dB657fA54763abd0C3a0aa9', '0x14dC79964da2C08b23698B3D3cc7Ca32193d9955',
  '0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f', '0xa0Ee7A142d267C1f36714E4a8F75612F20a79720',
  '0xBcd4042DE499D14e55001CcbB24a551F3b954096', '0x71bE63f3384f5fb98995898A86B02Fb2426c5788',
  '0xFABB0ac9d68B0B445fB7357272Ff202C5651694a', '0x1CBd3b2770909D4e10f157cABC84C7264073C9Ec',
  '0xdF3e18d64BC6A983f673Ab319CCaE4f1a57C7097', '0xcd3B766CCDd6AE721141F452C550Ca635964ce71',
  '0x2546BcD3c84621e976D8185a91A922aE77ECEc30', '0xbDA5747bFD65F08deb54cb465eB87D40e51B197E',
  '0xdD2FD4581271e230360230F9337D5c0430Bf44C0', '0x8626f6940E2eb28930eFb4CeF49B2d1F2C9C1199',
];
const DEV_SET = new Set(WELL_KNOWN_DEV_ADDRESSES.map((a) => a.toLowerCase()));
/** True when the address belongs to one of the published anvil / hardhat dev keys. */
export const isWellKnownDevAddress = (address: string): boolean => DEV_SET.has(address.toLowerCase());

/** The minimal RPC surface the wallet needs (viem PublicClient satisfies it; tests inject fakes). */
export interface WalletRpc {
  getChainId(): Promise<number>;
  getBalance(a: { address: `0x${string}` }): Promise<bigint>;
  getTransactionCount(a: { address: `0x${string}`; blockTag: 'pending' }): Promise<number>;
  estimateGas(a: { account: `0x${string}`; to: `0x${string}`; data: Hex }): Promise<bigint>;
  estimateFeesPerGas(): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>;
  getBlock(a: { blockTag: 'latest' }): Promise<{ baseFeePerGas: bigint | null }>;
  sendRawTransaction(a: { serializedTransaction: Hex }): Promise<Hex>;
  waitForTransactionReceipt(a: { hash: Hex; timeout: number; pollingInterval?: number }): Promise<{ status: 'success' | 'reverted'; gasUsed: bigint; effectiveGasPrice: bigint; blockNumber: bigint }>;
  /** Non-blocking receipt read (throws or returns null while the transaction is not mined). Used to reconcile pending jobs. */
  getTransactionReceipt?(a: { hash: Hex }): Promise<{ status: 'success' | 'reverted'; gasUsed: bigint; effectiveGasPrice: bigint; blockNumber: bigint } | null>;
}

export interface WalletOptions {
  chainId: number;
  maxGasPriceWei: bigint;
  maxSpendPerHourWei: bigint;
  maxGasPerTx: bigint;
  /** estimateGas × (100 + pct) / 100. Default 20. */
  gasBufferPct?: number;
  receiptTimeoutMs?: number;
  pollingIntervalMs?: number;
  now?: () => number;
}

export interface Receipt {
  status: 'success' | 'reverted';
  gasUsed: bigint;
  effectiveGasPrice: bigint;
  blockNumber: bigint;
}

export interface Wallet {
  readonly address: `0x${string}`;
  sendTx(tx: { to: `0x${string}`; data: Hex }, budget?: SpendBudget): Promise<Hex>;
  waitReceipt(hash: Hex): Promise<Receipt>;
  /** Receipt if mined, else null (never waits). */
  receiptOf(hash: Hex): Promise<Receipt | null>;
  /** Base fee of the latest block (0 when the chain has none). */
  baseFee(): Promise<bigint>;
  /** eth_estimateGas from this signer (no buffer). */
  estimateGas(tx: { to: `0x${string}`; data: Hex }): Promise<bigint>;
  balance(): Promise<bigint>;
  /** Wei counted against the per-hour cap in the last 60 minutes. */
  spentLastHour(): bigint;
}

const HOUR = 3_600_000;
export type SpendBudget = 'jobs' | 'asp';

export function createWallet(rpc: WalletRpc, key: Hex | LocalAccount, opts: WalletOptions): Wallet {
  const account: LocalAccount = typeof key === 'string' ? privateKeyToAccount(key) : key;
  const now = opts.now ?? Date.now;
  const buffer = BigInt(100 + (opts.gasBufferPct ?? 20));
  let nonce: number | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  const spends: { at: number; wei: bigint; hash?: Hex; budget: SpendBudget }[] = [];

  const spent = (budget?: SpendBudget): bigint => {
    const cut = now() - HOUR;
    while (spends.length && spends[0]!.at <= cut) spends.shift();
    return spends.reduce((s, x) => (budget === undefined || x.budget === budget ? s + x.wei : s), 0n);
  };

  const locked = <T>(f: () => Promise<T>): Promise<T> => {
    const run = queue.then(f, f);
    queue = run.catch(() => undefined);
    return run;
  };

  async function sendTx(tx: { to: `0x${string}`; data: Hex }, budget: SpendBudget = 'jobs'): Promise<Hex> {
    return locked(async () => {
      const [fees, block] = await Promise.all([rpc.estimateFeesPerGas(), rpc.getBlock({ blockTag: 'latest' })]);
      const base = block.baseFeePerGas ?? 0n;
      if (base > opts.maxGasPriceWei) throw new WalletError('gas_price_too_high', 'network gas price is above the configured cap');
      const maxFeePerGas = fees.maxFeePerGas > opts.maxGasPriceWei ? opts.maxGasPriceWei : fees.maxFeePerGas;
      const maxPriorityFeePerGas = fees.maxPriorityFeePerGas > maxFeePerGas ? maxFeePerGas : fees.maxPriorityFeePerGas;
      const gas = ((await rpc.estimateGas({ account: account.address, to: tx.to, data: tx.data })) * buffer) / 100n;
      if (gas > opts.maxGasPerTx) throw new WalletError('gas_limit_too_high', 'transaction needs more gas than the configured per-transaction cap');
      const worst = gas * maxFeePerGas;
      if (spent(budget) + worst > opts.maxSpendPerHourWei) throw new WalletError('spend_cap_reached', 'hourly gas spend cap reached');
      if (nonce === null) nonce = await rpc.getTransactionCount({ address: account.address, blockTag: 'pending' });
      const serializedTransaction = await account.signTransaction({
        type: 'eip1559',
        chainId: opts.chainId,
        to: tx.to,
        data: tx.data,
        value: 0n,
        gas,
        nonce,
        maxFeePerGas,
        maxPriorityFeePerGas,
      });
      let hash: Hex;
      try {
        hash = await rpc.sendRawTransaction({ serializedTransaction });
      } catch {
        nonce = null; // re-read from the node next time (the tx may or may not have been accepted)
        throw new WalletError('send_failed', 'the node refused the transaction');
      }
      nonce += 1;
      spends.push({ at: now(), wei: worst, hash, budget });
      return hash;
    });
  }

  async function waitReceipt(hash: Hex): Promise<Receipt> {
    let r: Receipt;
    try {
      r = await rpc.waitForTransactionReceipt({ hash, timeout: opts.receiptTimeoutMs ?? 60_000, pollingInterval: opts.pollingIntervalMs ?? 500 });
    } catch {
      throw new WalletError('receipt_timeout', 'no receipt within the timeout');
    }
    const s = spends.find((x) => x.hash === hash);
    if (s) s.wei = r.gasUsed * r.effectiveGasPrice;
    return { status: r.status, gasUsed: r.gasUsed, effectiveGasPrice: r.effectiveGasPrice, blockNumber: r.blockNumber };
  }

  async function receiptOf(hash: Hex): Promise<Receipt | null> {
    if (!rpc.getTransactionReceipt) return null;
    let r: Awaited<ReturnType<NonNullable<WalletRpc['getTransactionReceipt']>>>;
    try {
      r = await rpc.getTransactionReceipt({ hash });
    } catch {
      return null; // not mined yet (viem throws TransactionReceiptNotFoundError) or RPC error: try again later
    }
    if (!r) return null;
    const s = spends.find((x) => x.hash === hash);
    if (s) s.wei = r.gasUsed * r.effectiveGasPrice;
    return { status: r.status, gasUsed: r.gasUsed, effectiveGasPrice: r.effectiveGasPrice, blockNumber: r.blockNumber };
  }

  return {
    address: account.address,
    sendTx,
    waitReceipt,
    receiptOf,
    baseFee: async () => (await rpc.getBlock({ blockTag: 'latest' })).baseFeePerGas ?? 0n,
    estimateGas: (tx) => rpc.estimateGas({ account: account.address, to: tx.to, data: tx.data }),
    balance: () => rpc.getBalance({ address: account.address }),
    spentLastHour: () => spent(),
  };
}
