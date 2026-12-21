/**
 * Networks and the capability matrix (docs/multichain/capability-matrix.md).
 *
 * One cell per network x client x operation. The UI, docs and SDK read these cells; nothing else decides whether a
 * network or an operation is offered. Robinhood Chain cells are derived from the feature registry (maturity.ts), so
 * there is one source of truth for what is live there. Cells for other networks are written here, with their reason
 * and evidence. Remote configuration never changes a cell: a cell changes only in a reviewed code change.
 */
import { getFeature, type FeatureId } from './maturity.ts';

/** CAIP-2 network identity. Names can overlap between networks; the id does not. */
export type NetworkId = `eip155:${number}`;

export interface NetworkInfo {
  id: NetworkId;
  chainId: number;
  name: string;
  /** Short label for chips and table rows. */
  short: string;
  family: 'evm';
  testnet: boolean;
  /** Robinhood Chain is Omega's home: the canonical $OMEGA, vaults and privacy pools live there only. */
  home: boolean;
}

export const ROBINHOOD: NetworkInfo = { id: 'eip155:4663', chainId: 4663, name: 'Robinhood Chain', short: 'Robinhood', family: 'evm', testnet: false, home: true };
export const BASE: NetworkInfo = { id: 'eip155:8453', chainId: 8453, name: 'Base', short: 'Base', family: 'evm', testnet: false, home: false };

/** Networks a user can choose in a wallet view, in display order. Home first. */
export const WALLET_NETWORKS: readonly NetworkInfo[] = [ROBINHOOD, BASE];

export function networkById(id: string): NetworkInfo | undefined {
  return WALLET_NETWORKS.find((n) => n.id === id);
}
export function networkByChainId(chainId: number): NetworkInfo | undefined {
  return WALLET_NETWORKS.find((n) => n.chainId === chainId);
}

export const CAPABILITIES = [
  'discover',
  'watch',
  'receive',
  'send',
  'dapp_sessions',
  'simulation',
  'approval_management',
  'swap',
  'bridge',
  'buy_omega',
  'vault_deposit',
  'protected_withdrawal',
  'recovery',
  'private_receive',
  'private_spend',
  'private_swap',
] as const;
export type Capability = (typeof CAPABILITIES)[number];

export const CLIENTS = ['web', 'extension', 'mobile', 'sdk'] as const;
export type Client = (typeof CLIENTS)[number];

/** unsupported → planned → local → testnet → reviewed_pilot → live; paused keeps exits and history only. */
export type CellState = 'unsupported' | 'planned' | 'local' | 'testnet' | 'reviewed_pilot' | 'live' | 'paused';

export interface CapabilityCell {
  state: CellState;
  /** Plain words, shown to users when the operation is not available. */
  reason: string;
  /** Limits that hold even when the cell is usable, e.g. preview only. */
  restrictions: readonly ('preview_only' | 'no_signing' | 'read_only')[];
  dependsOn: readonly Capability[];
  /** Files, tests or feature ids that back the state. */
  evidence: readonly string[];
  owner: 'founder' | 'engineering';
}

const cell = (state: CellState, reason: string, evidence: readonly string[], restrictions: CapabilityCell['restrictions'] = [], dependsOn: readonly Capability[] = []): CapabilityCell => ({ state, reason, restrictions, dependsOn, evidence, owner: 'engineering' });

/** Robinhood Chain operations backed by a feature in the registry (maturity.ts). */
const ROBINHOOD_FEATURE: Record<Capability, FeatureId | null> = {
  discover: 'web-app',
  watch: 'web-app',
  receive: 'web-wallet',
  send: 'web-wallet',
  dapp_sessions: 'walletconnect',
  simulation: 'tx-screening',
  approval_management: 'allowance-review',
  swap: 'public-swap',
  bridge: 'partner-bridges',
  buy_omega: 'omega-token',
  vault_deposit: 'pq-vault',
  protected_withdrawal: 'pq-vault',
  recovery: 'vault-recovery',
  private_receive: 'stealth-addresses',
  private_spend: 'private-sends',
  private_swap: 'private-swap',
};

/** The release of each client, from the feature registry. A client that is not released caps every cell at `local`. */
const CLIENT_FEATURE: Record<Client, FeatureId> = { web: 'web-app', extension: 'extension', mobile: 'mobile', sdk: 'sdk' };
const CLIENT_NAME: Record<Client, string> = { web: 'web app', extension: 'browser extension', mobile: 'Omega Wallet app', sdk: 'SDK' };

function robinhoodCell(client: Client, op: Capability): CapabilityCell {
  const id = ROBINHOOD_FEATURE[op];
  if (!id) return cell('unsupported', 'Not offered on Robinhood Chain.', []);
  // The SDK reads and builds unsigned transactions; the user's wallet signs. It has no app sessions of its own.
  if (client === 'sdk' && (op === 'dapp_sessions' || op === 'recovery')) return cell('unsupported', 'Not in the SDK: it has no app sessions or vault recovery; it builds transactions for the wallet that signs them.', ['packages/sdk']);
  const f = getFeature(id);
  const rel = getFeature(CLIENT_FEATURE[client]);
  const evidence = [`feature:${id}`, `feature:${CLIENT_FEATURE[client]}`];
  const restrictions: CapabilityCell['restrictions'] = client === 'sdk' ? ['no_signing'] : [];
  if (f.availability !== 'Live') return cell('planned', `${f.name}: ${f.availability.toLowerCase()} on Robinhood Chain.`, evidence, restrictions);
  if (rel.availability !== 'Live') return cell('local', `${f.name} is live on Robinhood Chain; the ${CLIENT_NAME[client]} is not released yet.`, evidence, restrictions);
  return cell('live', `${f.name}: live on Robinhood Chain in the ${CLIENT_NAME[client]}.`, evidence, restrictions);
}

const HOME_ONLY = (what: string) => `${what} ${what.endsWith('s') ? 'are' : 'is'} available on Robinhood Chain only. Nothing on Base is moved or converted for it.`;

/**
 * Base, web app. Balances, receive and sends signed in the user's own wallet, built and fork-tested locally. Not shown
 * in production builds while the state is `local`; going live is a founder decision (docs/multichain/checkpoint.md).
 */
const BASE_WEB: Record<Capability, CapabilityCell> = {
  discover: cell('local', 'Base balances (ETH, USDC, WETH): local build only, not released yet.', ['apps/web/src/flows/multichain.ts', 'apps/web/src/flows/tokens.ts', 'apps/web/e2e/multichain.mjs'], ['read_only']),
  watch: cell('local', 'Viewing an address on Base: local build only.', ['apps/web/src/flows/multichain.ts'], ['read_only']),
  receive: cell('local', 'Receiving on Base: local build only.', ['apps/web/src/pages/Receive.tsx'], ['read_only']),
  send: cell('local', 'Sending on Base: local build only, not released yet. Signed in your own wallet after the same checks as on Robinhood Chain.', ['apps/web/src/pages/Send.tsx', 'apps/web/e2e/multichain.mjs'], [], ['simulation']),
  dapp_sessions: cell('unsupported', 'Connecting apps on Base is not offered yet.', []),
  simulation: cell('local', 'Base transfer checks run against the Base RPC (eth_call and gas estimate).', ['apps/web/src/flows/basePreview.ts'], ['read_only']),
  approval_management: cell('planned', 'Checking token permissions on Base is planned (Milestone B).', []),
  swap: cell('unsupported', 'Swaps on Base are not offered. Omega swaps run on Robinhood Chain.', []),
  bridge: cell('unsupported', 'Bridging from Base is not offered yet. Bridging from Robinhood Chain to Base is.', []),
  buy_omega: cell('unsupported', '$OMEGA exists on Robinhood Chain only. There is no $OMEGA on Base, and Omega will not create one.', []),
  vault_deposit: cell('unsupported', HOME_ONLY('Quantum-resistant vaults'), []),
  protected_withdrawal: cell('unsupported', HOME_ONLY('Protected withdrawals'), []),
  recovery: cell('unsupported', HOME_ONLY('Vault recovery'), []),
  private_receive: cell('unsupported', HOME_ONLY('Private receive codes'), []),
  private_spend: cell('unsupported', HOME_ONLY('Private sends'), []),
  private_swap: cell('unsupported', HOME_ONLY('Private swaps'), []),
};

const UNSUPPORTED_CLIENT = (n: NetworkInfo, client: Client) => cell('unsupported', `${n.name} is not offered in the ${client === 'sdk' ? 'SDK' : client} yet.`, []);

export function capabilityCell(client: Client, network: NetworkInfo, op: Capability): CapabilityCell {
  if (network.home) return robinhoodCell(client, op);
  if (network.id === BASE.id && client === 'web') return BASE_WEB[op];
  return UNSUPPORTED_CLIENT(network, client);
}

/** Usable in this build: production only shows reviewed and live cells; local and e2e builds also show local ones. */
export function cellUsable(c: CapabilityCell, build: 'production' | 'local'): boolean {
  if (c.state === 'live' || c.state === 'reviewed_pilot') return true;
  return build === 'local' && (c.state === 'local' || c.state === 'testnet');
}

/** Networks a client offers in this build: home always, others when their discover cell is usable. */
export function offeredNetworks(client: Client, build: 'production' | 'local'): readonly NetworkInfo[] {
  return WALLET_NETWORKS.filter((n) => n.home || cellUsable(capabilityCell(client, n, 'discover'), build));
}
