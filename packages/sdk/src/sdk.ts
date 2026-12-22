/**
 * OMEGA SDK facade. Read-only by default; transaction *building* only — signing happens in the user's
 * wallet (EIP-1193) or on-device vault signer. The SDK has no backend signing and no key export.
 */
import type { Hex } from 'viem';
import { hexToBytes } from 'viem';
import {
  CHAINS,
  checkNetwork,
  createCanonicalBridgeAdapter,
  createHoodLockAdapter,
  createReadClient,
  createWalletSession,
  buildExactInputSingleTx,
  buildExactApprovalTx,
  estimateFees,
  getChain,
  OMEGA_DEPLOYMENTS,
  omegaDeployment,
  probeFinality,
  quoteUniswapV3ExactIn,
  readErc20Allowance,
  readErc20Balance,
  readErc20Metadata,
  readHoodLockEvents,
  simulateCall,
  UnsupportedNetworkError,
  type ChainUse,
  type Eip1193Provider,
  type EventReadOptions,
  type FeeTier,
  type QuoteRequest,
  type ReadClient,
  type VaultSigner,
  type WalletSession,
} from '@omega/chain';
import { FEATURES, splitOf, type Quote } from '@omega/domain';
import { analyzeTransaction, analyzeTypedData, buildRevokeTx, envelopeSimulation, scanAllowances, type AnalysisContext, type ScanOptions, type TxInput, type TypedDataInput } from '@omega/security';
import { buildVaultAction, describeVaultAction, encodeVaultAuthPayload, vaultAuthDigest, type VaultAction, type VaultActionName, type VaultDomain } from '@omega/crypto';
import { createRevenueApiClient, type RevenueApiOptions } from './revenueApi.ts';
import { createStealthApi } from './stealth.ts';

export const SDK_VERSION = '0.4.0' as const;

/**
 * Omega contract addresses on a chain, from the published deployments file (contracts/deployments/<chainId>/omega.json).
 * Robinhood Chain 4663 has the core deployed (plan 0xe5ce27c7…6ea1e9); deferred parts (buyback, burn, privacy) are
 * left out because they are not deployed. Empty object for a chain with no deployment. Never a guessed address.
 */
export function omegaContracts(chainId: number): Readonly<Record<string, `0x${string}`>> {
  const f = OMEGA_DEPLOYMENTS[chainId];
  if (!f) return {};
  const out: Record<string, `0x${string}`> = {};
  for (const k of Object.keys(f.contracts)) {
    const a = omegaDeployment(chainId, k);
    if (a) out[k] = a;
  }
  return out;
}

export interface OmegaSdkOptions {
  chainId: number;
  rpcUrl?: string;
  /** Optional injected wallet for external signing. */
  wallet?: Eip1193Provider;
  /** Optional on-device vault signer (from @omega/crypto createLocalVaultSigner). */
  vaultSigner?: VaultSigner;
  /** Testnet writes require explicit approval. Mainnet is read-only for SDK-sent writes: on 4663 the SDK builds unsigned
   *  transactions for the user's own wallet, it never signs or sends on its own. */
  writeApproved?: boolean;
  api?: RevenueApiOptions;
}

export interface Capabilities {
  sdkVersion: typeof SDK_VERSION;
  chain: { id: number; name: string; status: string; finalizedTag: boolean; stylus: boolean } | null;
  supported: boolean;
  reads: boolean;
  writes: boolean;
  externalSigning: boolean;
  vaultSigning: boolean;
  features: { id: string; availability: string; maturity: string }[];
}

export function discoverCapabilities(chainId: number, opts: { wallet?: boolean; vaultSigner?: boolean; writeApproved?: boolean } = {}): Capabilities {
  const c = getChain(chainId);
  return {
    sdkVersion: SDK_VERSION,
    chain: c ? { id: c.id, name: c.name, status: c.status, finalizedTag: c.finality.finalizedTag, stylus: c.capabilities.stylus.enabled } : null,
    supported: !!c,
    reads: !!c,
    writes: checkNetwork(chainId, 'write', { writeApproved: opts.writeApproved ?? false }).ok,
    externalSigning: !!opts.wallet,
    vaultSigning: !!opts.vaultSigner,
    features: FEATURES.map((f) => ({ id: f.id, availability: f.availability, maturity: f.maturity })),
  };
}

/** Unsupported-network detection for dApps: returns a typed reason instead of throwing. */
export function detectNetwork(chainId: number, use: ChainUse = 'read', writeApproved = false) {
  const r = checkNetwork(chainId, use, { writeApproved });
  return r.ok ? { supported: true as const, chain: r.chain } : { supported: false as const, reason: r.reason, supportedChains: CHAINS.map((c) => ({ id: c.id, name: c.name, status: c.status })) };
}

export interface UnsignedTx {
  chainId: number;
  to: `0x${string}`;
  data: Hex;
  value: bigint;
  description: string;
}

export function createOmegaSdk(opts: OmegaSdkOptions) {
  if (!getChain(opts.chainId)) throw new UnsupportedNetworkError(opts.chainId);
  const rc: ReadClient = createReadClient(opts.chainId, opts.rpcUrl ? { rpcUrl: opts.rpcUrl } : {});
  const session: WalletSession | undefined = opts.wallet ? createWalletSession(opts.wallet) : undefined;
  const hl = () => createHoodLockAdapter(rc);
  const writes = () => checkNetwork(opts.chainId, 'write', { writeApproved: opts.writeApproved ?? false }).ok;

  return {
    version: SDK_VERSION,
    chainId: opts.chainId,
    readClient: rc,
    capabilities: () => discoverCapabilities(opts.chainId, { wallet: !!opts.wallet, vaultSigner: !!opts.vaultSigner, writeApproved: opts.writeApproved ?? false }),

    chain: {
      finality: () => probeFinality(rc),
      fees: () => estimateFees(rc),
    },

    hoodlock: {
      totalLocks: () => hl().totalLocks(),
      fee: () => hl().fee(),
      getLock: (id: bigint) => hl().getLock(id),
      /** Uses the stale-ownership filter; never trust raw locksByOwner. */
      locksOf: (owner: `0x${string}`) => hl().getOwnedLocks(owner),
      events: (o: EventReadOptions) => readHoodLockEvents(rc, o),
      /** Deep link to the real HoodLock flow; Omega does not create locks itself. */
      lockFlowNotice: 'Lock, extend and withdraw go straight to HoodLock\'s own locker, signed by your own wallet. Omega builds and checks the call; it never holds the tokens.',
    },

    tokens: {
      metadata: (token: `0x${string}`) => readErc20Metadata(rc, token),
      balance: (token: `0x${string}`, owner: `0x${string}`) => readErc20Balance(rc, token, owner),
      allowance: (token: `0x${string}`, owner: `0x${string}`, spender: `0x${string}`) => readErc20Allowance(rc, token, owner, spender),
    },

    tx: {
      quoteSwap: (req: QuoteRequest) => quoteUniswapV3ExactIn(rc, req),
      buildSwap: (quote: Quote, fee: FeeTier): UnsignedTx => ({ chainId: opts.chainId, ...buildExactInputSingleTx(opts.chainId, quote, fee), description: quote.expectedAction.description }),
      buildExactApproval: (token: `0x${string}`, spender: `0x${string}`, amount: bigint): UnsignedTx => ({ chainId: opts.chainId, ...buildExactApprovalTx(token, spender, amount), description: `Approve exactly ${amount} base units for ${spender}` }),
      buildRevoke: (token: `0x${string}`, spender: `0x${string}`, kind: 'erc20' | 'operator' = 'erc20'): UnsignedTx => buildRevokeTx(opts.chainId, { token, spender, kind }),
      buildCanonicalWithdrawal: (amount: bigint, recipient: `0x${string}`): UnsignedTx => ({ chainId: opts.chainId, ...createCanonicalBridgeAdapter().buildSourceTx({ asset: 'native', amount, recipient }), description: 'Withdraw ETH to Ethereum via the canonical bridge (about 6.4 days, then claim on Ethereum)' }),
      simulate: (tx: { from: `0x${string}`; to: `0x${string}`; data?: Hex; value?: bigint }) => simulateCall(rc, { chainId: opts.chainId, ...tx }),
      /**
       * Send through the user's own wallet after review. Refuses on read-only chains and when the wallet's
       * chain/account changed since `binding` was taken.
       */
      async sendWithWallet(tx: UnsignedTx, binding: ReturnType<WalletSession['bind']>): Promise<Hex> {
        if (!session) throw new Error('no wallet connected');
        if (!writes()) throw new Error(`writes are not allowed on chain ${opts.chainId}`);
        if (tx.chainId !== opts.chainId) throw new Error('transaction is for a different chain');
        return session.sendTransaction(binding, { to: tx.to, data: tx.data, value: tx.value });
      },
    },

    security: {
      /** Simulates (eth_call) then analyzes locally. Pass `simulate: false` to skip the RPC call. */
      async analyze(tx: TxInput, ctx: Omit<AnalysisContext, 'chainId' | 'now' | 'simulation'> & { now?: number; simulate?: boolean }) {
        const now = ctx.now ?? Date.now();
        const sim = ctx.simulate === false ? undefined : await simulateCall(rc, { chainId: opts.chainId, from: tx.from, to: tx.to, ...(tx.data ? { data: tx.data } : {}), ...(tx.value !== undefined ? { value: tx.value } : {}) });
        return analyzeTransaction(tx, { ...ctx, chainId: opts.chainId, now, simulation: envelopeSimulation(sim, now) });
      },
      analyzeTypedData: (t: TypedDataInput, ctx: Omit<AnalysisContext, 'chainId' | 'now'> & { now?: number }) => analyzeTypedData(t, { ...ctx, chainId: opts.chainId, now: ctx.now ?? Date.now() }),
      scanAllowances: (owner: `0x${string}`, o: ScanOptions) => scanAllowances(rc, owner, o),
    },

    vault: {
      /** Canonical payload + digest + review summary. Pure; nothing is signed. */
      buildAuthorization(domain: VaultDomain, name: VaultActionName, fields: Parameters<typeof buildVaultAction>[1]) {
        if (domain.chainId !== opts.chainId) throw new Error(`vault domain chain ${domain.chainId} does not match the SDK chain ${opts.chainId}`);
        const action: VaultAction = buildVaultAction(name, fields, { domain });
        const payload = encodeVaultAuthPayload(action);
        const digest = vaultAuthDigest(domain, action);
        return { action, payload, digest, summary: describeVaultAction(domain, action) };
      },
      /** Signs on this device with the local signer (user unlock required inside the signer). */
      async sign(auth: { payload: Hex; digest: Hex; summary: string }): Promise<Uint8Array> {
        if (!opts.vaultSigner) throw new Error('no local vault signer on this device');
        return opts.vaultSigner.sign({ payload: hexToBytes(auth.payload), digest: hexToBytes(auth.digest), summary: auth.summary });
      },
      status: 'Launching soon: no OMEGA vault is deployed yet; vault methods build and sign locally only (key-lifecycle v1).' as const,
    },

    /** Stealth addresses (ERC-5564 / ERC-6538): build and read only. See docs/privacy/stealth-addresses.md. */
    stealth: createStealthApi(rc),

    revenue: {
      api: createRevenueApiClient(opts.api),
      /** Local preview of the 40/50/10 split for an amount (same math as RevenueRouter.splitOf). */
      previewSplit: (amount: bigint) => splitOf(amount),
    },

    wallet: session,
  };
}

export type OmegaSdk = ReturnType<typeof createOmegaSdk>;
