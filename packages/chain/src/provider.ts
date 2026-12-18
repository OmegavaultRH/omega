/**
 * Provider interfaces (brief §09): connection, network switch, balances, simulation, external signing,
 * vault signing, read-only data, finality, explorer, fee estimates and capability flags.
 *
 * `OmegaChainProvider` composes three independent parts so that each surface can supply what it has:
 *   - a read client (always; public RPC),
 *   - an optional external wallet session (EIP-1193, may authorize deposits/ordinary transactions),
 *   - an optional vault signer (local PQ device key, implemented in @omega/crypto).
 * External wallet authority and vault authority are deliberately separate.
 */
import type { Hex } from 'viem';
import { checkNetwork, explorerAddressUrl, explorerTxUrl, type OmegaChain } from './chains.ts';
import {
  estimateFees,
  getNativeBalance,
  probeFinality,
  simulateCall,
  txFinality,
  type BalanceRead,
  type FeeEstimate,
  type FinalitySnapshot,
  type ReadClient,
  type SimulationRequest,
  type SimulationResult,
} from './read.ts';
import { readErc20Balance } from './erc20.ts';
import type { SessionBinding, WalletSession } from './eip.ts';

export interface ProviderCapabilities {
  chainId: number;
  read: true;
  externalSigning: boolean;
  vaultSigning: boolean;
  switchNetwork: boolean;
  simulation: 'eth_call' | 'none';
  finalityTags: boolean;
  writesAllowed: boolean;
  limitations: readonly string[];
}

/** Canonical vault authorization request handed to a local signer. Encoding lives in @omega/crypto. */
export interface VaultAuthRequest {
  /** Canonical encoded payload bytes (see @omega/crypto encodeVaultAuthPayload). */
  payload: Uint8Array;
  /** 32-byte digest that is actually signed. */
  digest: Uint8Array;
  /** Human-readable summary the signer UI must display before unlocking keys. */
  summary: string;
}

export interface VaultSigner {
  /** Identifier of the device key (hash of the public key). */
  readonly deviceKeyId: Hex;
  readonly algorithm: 'ML-DSA-65';
  publicKey(): Uint8Array;
  /** Must require local user presence/unlock; never exports the secret key. */
  sign(req: VaultAuthRequest): Promise<Uint8Array>;
}

export interface OmegaChainProvider {
  readonly chain: OmegaChain;
  capabilities(): ProviderCapabilities;
  connect(): Promise<{ account: `0x${string}`; chainId: number }>;
  switchNetwork(chainId: number): Promise<void>;
  nativeBalance(address: `0x${string}`): Promise<BalanceRead>;
  tokenBalance(token: `0x${string}`, owner: `0x${string}`): Promise<{ raw: bigint; blockNumber: bigint; provider: string }>;
  simulate(req: Omit<SimulationRequest, 'chainId'>): Promise<SimulationResult>;
  feeEstimate(): Promise<FeeEstimate>;
  finality(): Promise<FinalitySnapshot>;
  txStatus(hash: Hex): ReturnType<typeof txFinality>;
  /** External wallet signing via EIP-1193; requires a valid session binding. */
  sendExternal(binding: SessionBinding, tx: { to: `0x${string}`; data?: Hex; value?: bigint; gas?: bigint }): Promise<Hex>;
  /** Vault signing delegated to the local signer. */
  signVault(req: VaultAuthRequest): Promise<Uint8Array>;
  explorer: { tx(hash: string): string | undefined; address(a: string): string | undefined };
}

export class CapabilityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CapabilityError';
  }
}

export function createChainProvider(parts: { read: ReadClient; wallet?: WalletSession; vaultSigner?: VaultSigner; writeApproved?: boolean }): OmegaChainProvider {
  const { read, wallet, vaultSigner } = parts;
  const chain = read.chain;
  const writes = checkNetwork(chain.id, 'write', { writeApproved: parts.writeApproved ?? false }).ok;
  const caps: ProviderCapabilities = {
    chainId: chain.id,
    read: true,
    externalSigning: !!wallet,
    vaultSigning: !!vaultSigner,
    switchNetwork: !!wallet,
    simulation: 'eth_call',
    finalityTags: chain.finality.finalizedTag,
    writesAllowed: writes,
    limitations: [
      'Simulation is eth_call + estimateGas only; no trace or asset-diff API is assumed.',
      ...(writes ? [] : [`Writes are disabled on ${chain.name} (${chain.status}).`]),
    ],
  };
  return {
    chain,
    capabilities: () => caps,
    async connect() {
      if (!wallet) throw new CapabilityError('no external wallet connected');
      const s = await wallet.connect();
      const account = s.accounts[0];
      if (!account || s.chainId === null) throw new CapabilityError('wallet returned no account');
      return { account, chainId: s.chainId };
    },
    async switchNetwork(id) {
      if (!wallet) throw new CapabilityError('no external wallet connected');
      await wallet.switchNetwork(id);
    },
    nativeBalance: (a) => getNativeBalance(read, a),
    async tokenBalance(token, owner) {
      const r = await readErc20Balance(read, token, owner);
      return { raw: r.raw, blockNumber: r.blockNumber, provider: r.provider };
    },
    simulate: (req) => simulateCall(read, { ...req, chainId: chain.id }),
    feeEstimate: () => estimateFees(read),
    finality: () => probeFinality(read),
    txStatus: (h) => txFinality(read, h),
    async sendExternal(binding, tx) {
      if (!wallet) throw new CapabilityError('no external wallet connected');
      if (!writes) throw new CapabilityError(`writes are not allowed on chain ${chain.id}`);
      if (binding.chainId !== chain.id) throw new CapabilityError('binding is for a different chain');
      return wallet.sendTransaction(binding, tx);
    },
    async signVault(req) {
      if (!vaultSigner) throw new CapabilityError('no vault signer on this device');
      if (req.digest.length !== 32) throw new CapabilityError('vault digest must be 32 bytes');
      return vaultSigner.sign(req);
    },
    explorer: { tx: (h) => explorerTxUrl(chain.id, h), address: (a) => explorerAddressUrl(chain.id, a) },
  };
}
