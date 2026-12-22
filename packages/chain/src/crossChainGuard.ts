/**
 * Wrong-chain guard for vaults and agent wallets (SEC-V-01 / SEC-E-01).
 *
 * An Omega vault or agent wallet is a contract on ONE chain. The same address on another chain is empty, or, where the
 * factory sits at another address there, can never hold that contract: ETH or tokens sent to it on the wrong chain are
 * stuck (frozen if the vault can never be created there). Before any send or bridge, the clients ask
 * `checkOmegaAccountChain`: if the recipient has no code on the destination chain but is a vault (`isVault`) or an
 * agent wallet (`isWallet`) of an Omega factory on another chain, the send is blocked with the chain it exists on.
 *
 * Read-only eth_call / eth_getCode. Nothing here signs or sends.
 */
import { getAddress, parseAbi, type Address } from 'viem';
import { OMEGA_DEPLOYMENTS, omegaDeployment } from './deployments.ts';
import { getReadableChain } from './chains.ts';
import type { ReadClient } from './read.ts';

/** Deployment keys of the factories whose products are per-chain accounts. */
export const VAULT_FACTORY_KEYS = ['vaultFactory', 'vaultFactoryStaged', 'vaultFactoryV2'] as const;
export const AGENT_FACTORY_KEYS = ['agentWalletFactory', 'agentWalletFactoryV2'] as const;

const FACTORY_ABI = parseAbi(['function isVault(address) view returns (bool)', 'function isWallet(address) view returns (bool)']);

export type OmegaAccountKind = 'vault' | 'agent_wallet';

export interface OmegaAccountElsewhere {
  chainId: number;
  chainName: string;
  kind: OmegaAccountKind;
  /** The factory that made it on that chain. */
  factory: Address;
  /**
   * The same factory (same address and the same deployments key) and, for vaults, the same verifier are deployed on
   * the destination chain, so the owner can create the identical account there (CREATE2 with the same inputs). Funds
   * sent there are then not lost, but stay out of reach until the owner creates it. The guard still blocks.
   */
  recreatableOnDestination: boolean;
}

export type OmegaAccountCheck =
  | { ok: true; reason: 'has_code_here' | 'not_an_omega_account' }
  | { ok: false; elsewhere: OmegaAccountElsewhere; message: string };

/** Factories of one chain, from its deployments file: [key, address, kind]. */
export function omegaAccountFactories(chainId: number): { key: string; address: Address; kind: OmegaAccountKind }[] {
  const out: { key: string; address: Address; kind: OmegaAccountKind }[] = [];
  for (const key of VAULT_FACTORY_KEYS) {
    const a = omegaDeployment(chainId, key);
    if (a) out.push({ key, address: a, kind: 'vault' });
  }
  for (const key of AGENT_FACTORY_KEYS) {
    const a = omegaDeployment(chainId, key);
    if (a) out.push({ key, address: a, kind: 'agent_wallet' });
  }
  return out;
}

const chainName = (id: number) => getReadableChain(id)?.name ?? `chain ${id}`;
const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

function recreatable(dest: number, src: number, key: string, factory: Address, kind: OmegaAccountKind): boolean {
  if (!same(omegaDeployment(dest, key), factory)) return false;
  // A vault's address also commits to the verifier it was created with.
  return kind === 'agent_wallet' || same(omegaDeployment(dest, 'mldsaVerifier'), omegaDeployment(src, 'mldsaVerifier'));
}

export function wrongChainMessage(to: string, destChainId: number, e: OmegaAccountElsewhere): string {
  const what = e.kind === 'vault' ? 'an Omega vault' : 'an Omega agent wallet';
  const dest = chainName(destChainId);
  return `${getAddress(to)} is ${what} on ${e.chainName} only. It does not exist on ${dest}: anything sent to it on ${dest} would be stuck${e.recreatableOnDestination ? ' until its owner creates the same account there' : ' for good'}. Send on ${e.chainName} instead.`;
}

/**
 * Checks a recipient before a send or bridge to `destChainId`.
 * @param readers read clients for the other Omega chains (any subset; chains without a reader are not checked).
 */
export async function checkOmegaAccountChain(args: {
  to: string;
  destChainId: number;
  dest: Pick<ReadClient, 'client'>;
  readers: Readonly<Record<number, Pick<ReadClient, 'client'> | undefined>>;
}): Promise<OmegaAccountCheck> {
  const to = getAddress(args.to);
  const code = await args.dest.client.getCode({ address: to });
  if (code && code !== '0x') return { ok: true, reason: 'has_code_here' };
  for (const id of Object.keys(OMEGA_DEPLOYMENTS).map(Number)) {
    if (id === args.destChainId) continue;
    const rc = args.readers[id];
    if (!rc) continue;
    for (const f of omegaAccountFactories(id)) {
      const yes = await rc.client
        .readContract({ address: f.address, abi: FACTORY_ABI, functionName: f.kind === 'vault' ? 'isVault' : 'isWallet', args: [to] })
        .catch(() => false);
      if (yes) {
        const elsewhere: OmegaAccountElsewhere = { chainId: id, chainName: chainName(id), kind: f.kind, factory: f.address, recreatableOnDestination: recreatable(args.destChainId, id, f.key, f.address, f.kind) };
        return { ok: false, elsewhere, message: wrongChainMessage(to, args.destChainId, elsewhere) };
      }
    }
  }
  return { ok: true, reason: 'not_an_omega_account' };
}
