/**
 * Test helpers: an in-memory chain with an EIP-3009 token that really checks signatures (ECDSA, or ERC-1271 through a
 * fake contract wallet), request builders, and in-process servers. Keys are the well-known anvil test keys only.
 */
import { afterAll } from 'vitest';
import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, getAddress, hashTypedData, keccak256, numberToHex, pad, recoverAddress, toHex, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { CallReverted, type ChainIO, type LogLite, type ReceiptLite } from './chainio.ts';
import { EIP3009_ABI, ERC1271_ABI, NETWORKS, TRANSFER_TOPIC, TRANSFER_WITH_AUTHORIZATION_TYPES, type ChainId } from './chains.ts';
import { createFacilitator, type FacilitatorOptions } from './facilitator.ts';
import { startFacilitatorServer, type FacilitatorServerConfig } from './server.ts';

/** anvil accounts 0 (settlement), 1 (payer), 2 (seller), 3 (someone else). Public test keys. */
export const ANVIL_KEYS = {
  settlement: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  payer: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  seller: '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
  other: '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
} as const satisfies Record<string, Hex>;
export const PAYER = privateKeyToAccount(ANVIL_KEYS.payer);
export const SELLER = privateKeyToAccount(ANVIL_KEYS.seller).address;
export const OTHER = privateKeyToAccount(ANVIL_KEYS.other);
export const SETTLER = privateKeyToAccount(ANVIL_KEYS.settlement).address;
/** A contract wallet address (fake code on the in-memory chain). */
export const WALLET = getAddress('0x00000000000000000000000000000000000c0de1');

export const NOW_MS = 1_800_000_000_000;
export const NOW = BigInt(NOW_MS / 1000);

type WalletLogic = (digest: Hex, signature: Hex) => Hex | 'revert';

/** In-memory chain. `usedNonceBehaviour`: 'revert' (FiatToken) or 'silent' (USDG: emits, moves nothing, succeeds). */
export class FakeChain implements ChainIO {
  readonly chainId: ChainId;
  readonly token: Address;
  balances = new Map<string, bigint>();
  used = new Set<string>();
  wallets = new Map<string, WalletLogic>();
  receipts = new Map<string, ReceiptLite>();
  timestamps = new Map<bigint, bigint>();
  block = 100n;
  sent: Hex[] = [];
  calls = 0;
  /** Test switches. */
  failRpc = false;
  holdReceipts = false;
  sendDelayMs = 0;
  usedNonceBehaviour: 'revert' | 'silent';
  readonly sender?: Address;
  readonly sendTransaction?: (req: { to: Address; data: Hex }) => Promise<Hex>;

  constructor(chainId: ChainId, o: { sender?: Address; usedNonceBehaviour?: 'revert' | 'silent' } = {}) {
    this.chainId = chainId;
    this.token = NETWORKS[chainId].token.address;
    this.usedNonceBehaviour = o.usedNonceBehaviour ?? (chainId === 4663 ? 'silent' : 'revert');
    for (let b = 0n; b <= 200n; b++) this.timestamps.set(b, NOW - (100n - b) * 2n);
    if (o.sender) {
      this.sender = o.sender;
      this.sendTransaction = async (req) => {
        if (this.failRpc) throw new Error('down');
        if (this.sendDelayMs) await new Promise((r) => setTimeout(r, this.sendDelayMs));
        const hash = keccak256(toHex(`tx${this.sent.length}:${req.data}`));
        this.sent.push(hash);
        const r = this.execute(req.to, req.data);
        this.block++;
        this.receipts.set(hash, { status: r.ok ? 'success' : 'reverted', blockNumber: this.block, transactionHash: hash, logs: r.ok ? r.logs : [] });
        return hash;
      };
    }
  }

  fund(a: Address, v: bigint) {
    this.balances.set(a.toLowerCase(), (this.balances.get(a.toLowerCase()) ?? 0n) + v);
  }

  digest(a: { from: Address; to: Address; value: bigint; validAfter: bigint; validBefore: bigint; nonce: Hex }) {
    const t = NETWORKS[this.chainId].token;
    return hashTypedData({ domain: { name: t.name, version: t.version, chainId: this.chainId, verifyingContract: t.address }, types: TRANSFER_WITH_AUTHORIZATION_TYPES, primaryType: 'TransferWithAuthorization', message: a });
  }

  private sigOk(from: Address, digest: Hex, sig: Hex): boolean {
    const w = this.wallets.get(from.toLowerCase());
    if (w) {
      const r = w(digest, sig);
      return r !== 'revert' && r.toLowerCase() === '0x1626ba7e' + '0'.repeat(56);
    }
    return false;
  }

  /** Runs a token call; ok=false means revert (with data). */
  private execute(to: Address, data: Hex): { ok: true; logs: LogLite[]; ret: Hex } | { ok: false; data?: Hex } {
    if (to.toLowerCase() !== this.token.toLowerCase()) return { ok: false };
    const d = decodeFunctionData({ abi: EIP3009_ABI, data });
    if (d.functionName !== 'transferWithAuthorization') return { ok: false };
    const [from, too, value, validAfter, validBefore, nonce, signature] = d.args;
    const key = `${from.toLowerCase()}:${nonce.toLowerCase()}`;
    if (this.used.has(key)) return this.usedNonceBehaviour === 'silent' ? { ok: true, logs: [], ret: '0x' } : { ok: false };
    const t = BigInt(Math.floor(NOW_MS / 1000));
    if (t <= validAfter || t >= validBefore) return { ok: false };
    const digest = this.digest({ from, to: too, value, validAfter, validBefore, nonce });
    let valid = false;
    if (signature.length === 132) {
      try {
        valid = this._recovered.get(digest + signature)?.toLowerCase() === from.toLowerCase();
      } catch {
        valid = false;
      }
    }
    if (!valid) valid = this.sigOk(from, digest, signature);
    if (!valid) return { ok: false, data: '0x8baa579f' };
    const bal = this.balances.get(from.toLowerCase()) ?? 0n;
    if (bal < value) return { ok: false, data: '0x356680b7' };
    this.balances.set(from.toLowerCase(), bal - value);
    this.fund(too, value);
    this.used.add(key);
    return { ok: true, ret: '0x', logs: [{ address: this.token, topics: [TRANSFER_TOPIC, pad(from), pad(too)], data: numberToHex(value, { size: 32 }) }] };
  }

  /** ECDSA recoveries precomputed by `prepareSignature` (recover is async; the fake EVM is sync). */
  private _recovered = new Map<string, Address>();
  async prepareSignature(digest: Hex, sig: Hex) {
    try {
      this._recovered.set(digest + sig, await recoverAddress({ hash: digest, signature: sig }));
    } catch {
      // not ECDSA
    }
  }

  /** A mined token transfer (direct-transfer tests). */
  addTransfer(o: { from: Address; to: Address; value: bigint; token?: Address; status?: 'success' | 'reverted'; blockNumber?: bigint; hash?: Hex }): Hex {
    const hash = o.hash ?? keccak256(toHex(`transfer${this.receipts.size}:${o.from}:${o.to}:${o.value}`));
    const log: LogLite = { address: o.token ?? this.token, topics: [TRANSFER_TOPIC, pad(o.from), pad(o.to)], data: numberToHex(o.value, { size: 32 }) };
    this.receipts.set(hash, { status: o.status ?? 'success', blockNumber: o.blockNumber ?? this.block, transactionHash: hash, logs: [log] });
    return hash;
  }

  private guard() {
    this.calls++;
    if (this.failRpc) throw new Error('rpc down');
  }

  async getCode(a: Address) {
    this.guard();
    return this.wallets.has(a.toLowerCase()) ? ('0x6080' as Hex) : undefined;
  }
  async call(req: { to: Address; data: Hex; from?: Address }): Promise<Hex> {
    this.guard();
    const w = this.wallets.get(req.to.toLowerCase());
    if (w) {
      const d = decodeFunctionData({ abi: ERC1271_ABI, data: req.data });
      const r = w(d.args[0], d.args[1]);
      if (r === 'revert') throw new CallReverted(undefined);
      return r;
    }
    if (req.to.toLowerCase() !== this.token.toLowerCase()) throw new CallReverted(undefined);
    const d = decodeFunctionData({ abi: EIP3009_ABI, data: req.data });
    if (d.functionName === 'balanceOf') return encodeFunctionResult({ abi: EIP3009_ABI, functionName: 'balanceOf', result: this.balances.get(d.args[0].toLowerCase()) ?? 0n });
    if (d.functionName === 'authorizationState') return encodeFunctionResult({ abi: EIP3009_ABI, functionName: 'authorizationState', result: this.used.has(`${d.args[0].toLowerCase()}:${d.args[1].toLowerCase()}`) });
    // Simulation: run on a copy of the state.
    const snap = { b: new Map(this.balances), u: new Set(this.used) };
    const r = this.execute(req.to, req.data);
    this.balances = snap.b;
    this.used = snap.u;
    if (!r.ok) throw new CallReverted(r.data);
    return r.ret;
  }
  async getTransactionReceipt(hash: Hex) {
    this.guard();
    return this.receipts.get(hash) ?? null;
  }
  async getBlockNumber() {
    this.guard();
    return this.block;
  }
  async getBlockTimestamp(n: bigint) {
    this.guard();
    return this.timestamps.get(n) ?? NOW;
  }
  async waitForReceipt(hash: Hex, _t: number) {
    if (this.holdReceipts) return null;
    return this.receipts.get(hash) ?? null;
  }
}

export interface Auth {
  from: Address;
  to: Address;
  value: bigint;
  validAfter: bigint;
  validBefore: bigint;
  nonce: Hex;
}

let nonceCounter = 0;
export const freshNonce = (): Hex => keccak256(toHex(`nonce-${nonceCounter++}-${Math.random()}`));

export const requirements = (chainId: ChainId, version: 1 | 2, o: { amount?: bigint; payTo?: Address; method?: 'eip3009' | 'direct-transfer'; asset?: Address; network?: string } = {}) => {
  const n = NETWORKS[chainId];
  const amount = (o.amount ?? 10_000n).toString();
  return {
    scheme: 'exact',
    network: o.network ?? (version === 2 ? n.caip2 : n.v1Name),
    ...(version === 2 ? { amount } : { maxAmountRequired: amount, resource: 'https://api.example.com/data', description: 'data' }),
    asset: o.asset ?? n.token.address,
    payTo: o.payTo ?? SELLER,
    maxTimeoutSeconds: 60,
    extra: { name: n.token.name, version: n.token.version, ...(o.method === 'direct-transfer' ? { assetTransferMethod: 'direct-transfer' } : {}) },
  };
};

/** Signs an authorization with an EOA key (or returns the given signature) and builds the facilitator request body. */
export async function eip3009Body(chain: FakeChain, version: 1 | 2, o: { auth?: Partial<Auth>; signer?: typeof PAYER; signature?: Hex; req?: Record<string, unknown>; signChainId?: ChainId; signToken?: Address } = {}) {
  const rq = o.req ?? requirements(chain.chainId, version);
  const auth: Auth = { from: PAYER.address, to: SELLER, value: 10_000n, validAfter: NOW - 10n, validBefore: NOW + 60n, nonce: freshNonce(), ...o.auth };
  const t = NETWORKS[chain.chainId].token;
  const signer = o.signer ?? PAYER;
  const signature =
    o.signature ??
    (await signer.signTypedData({ domain: { name: t.name, version: t.version, chainId: o.signChainId ?? chain.chainId, verifyingContract: o.signToken ?? t.address }, types: TRANSFER_WITH_AUTHORIZATION_TYPES, primaryType: 'TransferWithAuthorization', message: auth }));
  await chain.prepareSignature(chain.digest(auth), signature);
  const payload = { signature, authorization: { from: auth.from, to: auth.to, value: auth.value.toString(), validAfter: auth.validAfter.toString(), validBefore: auth.validBefore.toString(), nonce: auth.nonce } };
  const paymentPayload = version === 2 ? { x402Version: 2, accepted: rq, payload } : { x402Version: 1, scheme: 'exact', network: rq.network, payload };
  return { x402Version: version, paymentPayload, paymentRequirements: rq, auth };
}

export function directBody(chainId: ChainId, version: 1 | 2, hash: Hex, o: { from?: Address; req?: Record<string, unknown>; value?: bigint } = {}) {
  const rq = o.req ?? requirements(chainId, version, { method: 'direct-transfer' });
  const payload = { transaction: hash, from: o.from ?? PAYER.address, to: SELLER, value: (o.value ?? 10_000n).toString(), asset: NETWORKS[chainId].token.address };
  const paymentPayload = version === 2 ? { x402Version: 2, accepted: rq, payload } : { x402Version: 1, scheme: 'exact', network: rq.network, payload: { ...payload, assetTransferMethod: 'direct-transfer' } };
  return { x402Version: version, paymentPayload, paymentRequirements: rq };
}

/** A facilitator on two fake chains (Base, Robinhood) with the payer funded. */
export function setup(o: Partial<FacilitatorOptions> & { verifyOnly?: boolean } = {}) {
  const sender = o.verifyOnly ? undefined : SETTLER;
  const base = new FakeChain(8453, sender ? { sender } : {});
  const hood = new FakeChain(4663, sender ? { sender } : {});
  base.fund(PAYER.address, 1_000_000n);
  hood.fund(PAYER.address, 1_000_000n);
  const f = createFacilitator({ chains: { 8453: { io: base }, 4663: { io: hood } }, now: () => NOW_MS, sleep: async () => {}, ...o });
  return { f, base, hood, chain: (id: ChainId) => (id === 8453 ? base : hood) };
}

/** An ERC-1271 wallet that accepts only digests registered for it, signed by its agent key (like Omega agent wallets v2). */
export function registerWallet(chain: FakeChain, agentKey: typeof PAYER, opts: { magic?: Hex } = {}) {
  const registered = new Set<string>();
  const recovered = new Map<string, string>();
  chain.wallets.set(WALLET.toLowerCase(), (digest, sig) => {
    if (!registered.has(digest.toLowerCase())) return encodeAbiParameters([{ type: 'bytes4' }], ['0xffffffff']);
    if (recovered.get(digest + sig)?.toLowerCase() !== agentKey.address.toLowerCase()) return encodeAbiParameters([{ type: 'bytes4' }], ['0xffffffff']);
    return encodeAbiParameters([{ type: 'bytes4' }], [opts.magic ?? '0x1626ba7e']);
  });
  return {
    async register(digest: Hex, sig: Hex) {
      registered.add(digest.toLowerCase());
      recovered.set(digest + sig, await recoverAddress({ hash: digest, signature: sig }));
    },
  };
}

const closers: (() => Promise<void>)[] = [];
export async function serve(o: Partial<FacilitatorServerConfig> & { facilitator?: ReturnType<typeof createFacilitator> } = {}) {
  const s = o.facilitator ? { f: o.facilitator } : setup();
  const r = await startFacilitatorServer({ log: () => {}, rateLimitRps: 1_000, rateLimitBurst: 10_000, ...o, facilitator: s.f });
  closers.push(r.close);
  return { ...r, ...s };
}
afterAll(async () => {
  for (const c of closers) await c();
});
