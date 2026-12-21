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
/** Next networks (docs/multichain/next-chains.md): offered in local builds only until their contracts are deployed. */
export const ARBITRUM: NetworkInfo = { id: 'eip155:42161', chainId: 42161, name: 'Arbitrum One', short: 'Arbitrum', family: 'evm', testnet: false, home: false };
export const OPTIMISM: NetworkInfo = { id: 'eip155:10', chainId: 10, name: 'OP Mainnet', short: 'OP', family: 'evm', testnet: false, home: false };
export const ETHEREUM: NetworkInfo = { id: 'eip155:1', chainId: 1, name: 'Ethereum', short: 'Ethereum', family: 'evm', testnet: false, home: false };

/** Networks a user can choose in a wallet view, in display order. Home first. */
export const WALLET_NETWORKS: readonly NetworkInfo[] = [ROBINHOOD, BASE, ARBITRUM, OPTIMISM, ETHEREUM];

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
  /**
   * A `local` cell that becomes `live` in a build where this condition holds (withBuildConditions). The only one today:
   * `base_privacy_relayer`, a Base privacy relayer URL configured in the build (web: VITE_PRIVACY_RELAYER_URL_8453).
   */
  liveWhen?: BuildCondition;
}

/** Build-time facts a cell can depend on (see CapabilityCell.liveWhen). */
export type BuildCondition = 'base_privacy_relayer';
export type BuildConditions = Partial<Record<BuildCondition, boolean>>;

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

/**
 * Base privacy pools (contracts/deployments/8453/privacy.json, VerifyOmegaPrivacy 71/71 on chain, 2026-12-21). The
 * contracts are live; the app offers them in production only once the Base relayer + ASP instance runs and its URL is in
 * the build (VITE_PRIVACY_RELAYER_URL_8453): without the ASP no private withdrawal can be proved. Until then `local`
 * (dev and e2e builds). docs/multichain/base-vaults-privacy.md.
 */
const BASE_PRIVACY = 'contracts/deployments/8453/privacy.json';
const BASE_PRIVACY_EVIDENCE = ['apps/web/src/pages/PrivacyShielded.tsx', 'apps/web/e2e/base-privacy-fork.mjs', 'contracts/test/multichain/OmegaBaseVaultsPrivacyFork.t.sol', BASE_PRIVACY];
const basePrivacy = (reason: string, evidence: readonly string[] = BASE_PRIVACY_EVIDENCE): CapabilityCell => ({ ...cell('local', `${reason} Opens on Base once Omega’s Base relayer is running.`, evidence), liveWhen: 'base_privacy_relayer' });

const HOME_ONLY = (what: string) => `${what} ${what.endsWith('s') ? 'are' : 'is'} available on Robinhood Chain only. Nothing on Base is moved or converted for it.`;

/**
 * Base, web app. Balances, receive, sends and swaps (through Omega's swap contract on Base) signed in the user's own
 * wallet: live in production since the Base deployment (contracts/deployments/8453/omega.json, VerifyOmegaBase 71/71 on
 * chain, 2026-12-21), and vaults through the staged vault factory (below). Privacy pools: `local` until the Base
 * relayer runs (basePrivacy above). Bridging from Base stays off until it is wired into the app
 * (docs/multichain/checkpoint.md).
 */
const BASE_DEPLOYMENT = 'contracts/deployments/8453/omega.json';
/**
 * Vaults on Base (vaultFactoryStaged in the Base deployments file): live since the Base fork run of the web app
 * (apps/web/e2e/base-vault-fork.mjs) passed against the deployed factory, verifier and fee sink (2026-12-21: two-step
 * creation, cancel and resume, ETH and USDC withdrawals with the 0.10% fee, recovery with the 24 words; every
 * transaction below Base's 2^24 gas cap) and the app's digest matched the deployed factory's (stagedVault.live.test.ts).
 */
const BASE_VAULTS: CellState = 'live';
const BASE_VAULT_EVIDENCE = ['apps/web/src/components/StagedCreate.tsx', 'apps/web/src/flows/writeGate.ts', 'packages/chain/src/stagedVault.ts', 'apps/web/e2e/base-vault-fork.mjs', 'contracts/test/multichain/OmegaBaseVaultsPrivacyFork.t.sol', BASE_DEPLOYMENT];
const BASE_WEB: Record<Capability, CapabilityCell> = {
  discover: cell('live', 'Base balances (ETH, USDC, WETH), read from the Base RPC. Each network shows its own balance; a total says when a network is missing or out of date.', ['apps/web/src/flows/multichain.ts', 'apps/web/src/flows/tokens.ts', 'apps/web/e2e/multichain.mjs'], ['read_only']),
  watch: cell('live', 'Viewing an address on Base, read-only.', ['apps/web/src/flows/multichain.ts', 'apps/web/e2e/multichain.mjs'], ['read_only']),
  receive: cell('live', 'Receiving on Base: the same address as on Robinhood Chain, shown with the network named.', ['apps/web/src/pages/Receive.tsx'], ['read_only']),
  send: cell('live', 'Sending ETH and tokens on Base, signed in your own wallet after the same checks as on Robinhood Chain (simulation, gas and Base’s data fee).', ['apps/web/src/pages/Send.tsx', 'apps/web/src/flows/basePreview.ts', 'apps/web/e2e/multichain.mjs'], [], ['simulation']),
  dapp_sessions: cell('unsupported', 'Connecting apps on Base is not offered yet.', []),
  simulation: cell('live', 'Base transactions are checked against the Base RPC before you sign (eth_call, gas estimate and the OP Stack data fee).', ['apps/web/src/flows/basePreview.ts', 'packages/chain/src/opStack.ts'], ['read_only']),
  approval_management: cell('planned', 'Checking token permissions on Base is planned (Milestone B).', []),
  swap: cell('live', 'Swaps on Base run only through Omega’s swap contract on Base (Omega fee 0.30%, 0.10% between stablecoins), signed in your own wallet after the same checks as on Robinhood Chain. Omega fees on Base are bridged to Robinhood Chain and split there like every other Omega fee.', ['apps/web/src/pages/Swap.tsx', 'apps/web/src/flows/anyToken.ts', 'apps/web/e2e/base-swap-fork.mjs', 'contracts/test/multichain/OmegaSwapRouterBaseFork.t.sol', BASE_DEPLOYMENT], [], ['simulation']),
  bridge: cell('unsupported', 'Bridging from Base is not offered yet. Bridging from Robinhood Chain to Base is.', []),
  buy_omega: cell('unsupported', '$OMEGA exists on Robinhood Chain only. There is no $OMEGA on Base, and Omega will not create one.', []),
  vault_deposit: cell(BASE_VAULTS, 'Quantum-resistant vaults on Base: the same vault as on Robinhood Chain, created in two steps from your wallet through Omega’s staged vault factory (Base limits the gas of one transaction). Deposits are plain sends to the vault address.', BASE_VAULT_EVIDENCE),
  protected_withdrawal: cell(BASE_VAULTS, 'Protected withdrawals on Base: signed with your vault’s quantum-safe device key on this device, sent by your wallet. Omega fee 0.10%, paid to Omega’s Base fee address in the same review.', BASE_VAULT_EVIDENCE, [], ['vault_deposit']),
  recovery: cell(BASE_VAULTS, 'Vault recovery on Base: your 24 words and the waiting time you chose, as on Robinhood Chain.', BASE_VAULT_EVIDENCE, [], ['vault_deposit']),
  private_receive: basePrivacy('Private receive codes for the Base ETH and USDC privacy pools. Private addresses (ERC-5564) stay on Robinhood Chain.'),
  private_spend: basePrivacy('Base privacy pools (ETH and USDC, classical and quantum): deposit (0.25% pool fee), private withdrawal and private send through the relayer or your own wallet, emergency exit.'),
  private_swap: basePrivacy('Shielded swaps between the Base ETH and USDC pools, through Omega’s swap contract on Base, once its Uniswap router is switched on.'),
};

/**
 * Base, browser extension. Balances, watch, receive, sends, pre-sign checks and swaps through Omega's swap contract on
 * Base, signed by the extension's own wallet after the same review as on Robinhood Chain (the review job, the reviewed
 * digest, the maximum network fee including Base's data fee, Base's 2^24 per-transaction gas cap). Fork-tested against
 * the deployed Base contracts (apps/extension/e2e/baseFork.mjs). Like every extension cell, `live` only once the
 * extension itself is released (feature `extension`); until then `local`, so release builds do not offer Base yet and
 * dev / e2e builds do. Websites connected to the extension stay on Robinhood Chain (dapp_sessions unsupported on Base).
 */
const BASE_EXTENSION_EVIDENCE = ['apps/extension/src/shared/baseNetwork.ts', 'apps/extension/src/background/wallet.ts', 'apps/extension/src/test/base.test.ts', 'apps/extension/e2e/baseFork.mjs', BASE_DEPLOYMENT];
function baseExtensionCell(op: Capability): CapabilityCell {
  const wired: Partial<Record<Capability, { reason: string; restrictions?: CapabilityCell['restrictions']; dependsOn?: readonly Capability[]; evidence?: readonly string[] }>> = {
    discover: { reason: 'Base balances (ETH, USDC, WETH), read from the Base RPC.', restrictions: ['read_only'] },
    watch: { reason: 'Viewing an address on Base, read-only.', restrictions: ['read_only'] },
    receive: { reason: 'Receiving on Base: the same address as on Robinhood Chain, shown with the network named.', restrictions: ['read_only'] },
    send: { reason: 'Sending ETH, USDC and WETH on Base, signed in the extension’s wallet after the same review as on Robinhood Chain (test run, gas and Base’s data fee).', dependsOn: ['simulation'] },
    simulation: { reason: 'Base transactions are test-run against the Base RPC before you sign (eth_call, gas estimate and the OP Stack data fee).', restrictions: ['read_only'] },
    swap: { reason: 'Swaps on Base run only through Omega’s swap contract on Base (Omega fee 0.30%, 0.10% between stablecoins), signed in the extension’s wallet after the same review as on Robinhood Chain. Approvals are exact-amount only.', dependsOn: ['simulation'] },
  };
  const w = wired[op];
  if (!w) {
    if (op === 'buy_omega') return cell('unsupported', '$OMEGA exists on Robinhood Chain only. There is no $OMEGA on Base, and Omega will not create one.', []);
    if (op === 'dapp_sessions') return cell('unsupported', 'Websites connected to the extension stay on Robinhood Chain; connecting apps on Base is not offered yet.', []);
    if (op === 'bridge') return cell('unsupported', 'Bridging from Base is not offered in the extension.', []);
    if (op === 'approval_management') return cell('planned', 'Checking token permissions on Base is planned.', []);
    return cell('planned', `${capabilityLabel(op)} on Base: offered in the web app, planned in the extension.`, ['docs/multichain/checkpoint.md']);
  }
  const rel = getFeature(CLIENT_FEATURE.extension);
  const evidence = [...BASE_EXTENSION_EVIDENCE, `feature:${CLIENT_FEATURE.extension}`];
  if (rel.availability !== 'Live') return cell('local', `${w.reason} The browser extension is not released yet.`, evidence, w.restrictions ?? [], w.dependsOn ?? []);
  return cell('live', w.reason, evidence, w.restrictions ?? [], w.dependsOn ?? []);
}
const CAPABILITY_LABEL: Partial<Record<Capability, string>> = { vault_deposit: 'Quantum-resistant vaults', protected_withdrawal: 'Protected withdrawals', recovery: 'Vault recovery', private_receive: 'Private receive codes', private_spend: 'Private sends', private_swap: 'Private swaps' };
const capabilityLabel = (op: Capability) => CAPABILITY_LABEL[op] ?? op;

/** The cell as this build offers it: a `local` cell whose liveWhen condition holds here is `live`. */
export function withBuildConditions(c: CapabilityCell, conditions: BuildConditions): CapabilityCell {
  return c.state === 'local' && c.liveWhen && conditions[c.liveWhen] ? { ...c, state: 'live' } : c;
}

/**
 * Arbitrum One, OP Mainnet and Ethereum, web app, LOCAL builds only. The Omega contracts for these networks are prepared
 * and rehearsed on local forks (contracts/deploy/<chain>.config.json, docs/multichain/next-chains.md) but not deployed:
 * balances, watch and receive are `local` (read-only, shown in local and e2e builds); sends and swaps need the
 * per-network send checks (fee model, data fee) and the deployed swap router, so they stay `planned`. Production never
 * shows a `local` cell (cellUsable), so production offers exactly Robinhood Chain and Base.
 */
const NEXT_DOC = 'docs/multichain/next-chains.md';
function nextNetworkWeb(n: NetworkInfo, configFile: string): Record<Capability, CapabilityCell> {
  const prepared = `Omega’s contracts for ${n.name} are prepared (${configFile}) but not deployed yet.`;
  const planned = (what: string) => cell('planned', `${what} on ${n.name} ${what.endsWith('s') ? 'come' : 'comes'} after Omega’s contracts are deployed there. ${prepared}`, [NEXT_DOC, configFile]);
  const notHere = (what: string) => cell('planned', `${what} on ${n.name}: planned. Today ${what.endsWith('s') ? 'they are' : 'it is'} available on Robinhood Chain (and its contracts are prepared for ${n.name}, not deployed).`, [NEXT_DOC, configFile]);
  return {
    discover: cell('local', `${n.name} ETH, USDC and WETH balances, read from the public ${n.name} RPC. Local builds only.`, ['apps/web/src/flows/multichain.ts', 'apps/web/src/flows/tokens.ts', NEXT_DOC], ['read_only']),
    watch: cell('local', `Viewing an address on ${n.name}, read-only. Local builds only.`, ['apps/web/src/flows/multichain.ts', NEXT_DOC], ['read_only']),
    receive: cell('local', `Receiving on ${n.name}: the same address as on Robinhood Chain, shown with the network named. Local builds only.`, ['apps/web/src/pages/Receive.tsx', NEXT_DOC], ['read_only']),
    send: planned('Sends'),
    dapp_sessions: cell('unsupported', `Connecting apps on ${n.name} is not offered.`, []),
    simulation: planned('Pre-sign checks'),
    approval_management: cell('planned', `Checking token permissions on ${n.name} is planned.`, []),
    swap: planned('Swaps through Omega’s swap contract'),
    bridge: cell('unsupported', `Bridging from ${n.name} is not offered yet.`, []),
    buy_omega: cell('unsupported', `$OMEGA exists on Robinhood Chain only. There is no $OMEGA on ${n.name}, and Omega will not create one.`, []),
    vault_deposit: notHere('Quantum-resistant vaults'),
    protected_withdrawal: notHere('Protected withdrawals'),
    recovery: notHere('Vault recovery'),
    private_receive: notHere('Private receive codes'),
    private_spend: notHere('Private sends'),
    private_swap: notHere('Private swaps'),
  };
}
const NEXT_WEB: Readonly<Record<string, Record<Capability, CapabilityCell>>> = {
  [ARBITRUM.id]: nextNetworkWeb(ARBITRUM, 'contracts/deploy/arbitrum.config.json'),
  [OPTIMISM.id]: nextNetworkWeb(OPTIMISM, 'contracts/deploy/optimism.config.json'),
  [ETHEREUM.id]: nextNetworkWeb(ETHEREUM, 'contracts/deploy/ethereum-core.config.json'),
};

const UNSUPPORTED_CLIENT = (n: NetworkInfo, client: Client) => cell('unsupported', `${n.name} is not offered in the ${client === 'sdk' ? 'SDK' : client} yet.`, []);

export function capabilityCell(client: Client, network: NetworkInfo, op: Capability): CapabilityCell {
  if (network.home) return robinhoodCell(client, op);
  if (network.id === BASE.id && client === 'web') return BASE_WEB[op];
  if (network.id === BASE.id && client === 'extension') return baseExtensionCell(op);
  const next = client === 'web' ? NEXT_WEB[network.id] : undefined;
  if (next) return next[op];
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
