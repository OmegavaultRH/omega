/**
 * The Omega tool definitions, in one framework-neutral table: name, title, description, zod input shape, hints, kind
 * and the handler. The MCP server (stdio and hosted HTTP) registers them from here, and @omega/agent-tools adapts the
 * same table to agent frameworks, so a schema or description is written once.
 *
 * Kinds:
 *   - `read`: reads chain state, returns JSON.
 *   - `build`: returns UNSIGNED transactions and the checks run on them. Nothing is signed or sent.
 *   - `sign`: the opt-in local agent signer (OMEGA_AGENT_SIGNER=1). Signs with a key kept on the user's machine. Never
 *     offered by a hosted server.
 */
import { z } from 'zod';
import { ToolError, type OmegaTools } from './tools.ts';
import { AgentWalletError } from './agentWallet.ts';
import { AgentSignerError } from './agentSigner.ts';

export type OmegaToolKind = 'read' | 'build' | 'sign';

/** Hints for clients (same meaning as MCP tool annotations). */
export interface OmegaToolHints {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface OmegaToolDefinition<Shape extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  /** zod object shape of the input (an empty shape for no input). */
  inputSchema: Shape;
  annotations: OmegaToolHints;
  kind: OmegaToolKind;
  /** Runs the tool. `input` has already been validated against `inputSchema`. */
  run: (tools: OmegaTools, input: z.infer<z.ZodObject<Shape>>) => Promise<unknown>;
}

export type AnyOmegaToolDefinition = OmegaToolDefinition<z.ZodRawShape>;

export const OMEGA_INSTRUCTIONS = `OMEGA on Robinhood Chain (chain 4663). Read-only and unsigned: tools never sign or send.
To swap: omega_swap_quote to show the price, then omega_swap_build with the account that will sign; send its transactions in order from that account, unchanged, and only if every check is ok.
Tokens other than ETH, WETH, USDG and OMEGA are identified ONLY by address and get a risk check; never trust a name or symbol you found somewhere.
To bridge out: omega_bridge_quote, then omega_bridge_build. To send: omega_send_build (it checks the recipient; never retype an address from memory). Private sends: omega_stealth_send_build.
Approvals: omega_approvals_scan, then omega_revoke_build. HoodLock: omega_hoodlock_locks, then omega_hoodlock_build. Vaults: omega_vault_read (vault withdrawals are signed only on the user's device).
Agent wallets (spend caps enforced on chain): omega_agent_wallet_read shows an agent wallet's caps, remaining amounts and allowed calls; omega_agent_wallet_build gives the OWNER's unsigned transactions (create, caps, agents, pause, withdraw). Pass agentWallet to omega_swap_build, omega_bridge_build or omega_send_build (account = the agent key) to get one execute transaction through the wallet, pre-checked against its caps and allowlist.
A result with ok: false is a refusal: tell the user why, do not work around it.
Before signing anything else, run omega_analyze_transaction on it.`;

export const SIGNER_INSTRUCTIONS = `
The local agent signer is ON: omega_agent_key_create makes this agent's own key (kept encrypted on this machine, never shown) and omega_agent_execute signs and sends an agent wallet execute transaction with it, after checking the policy, the caps and a simulation. It signs nothing else.
Strategies: omega_strategy_create runs a DCA, a limit order or a rebalance from an agent wallet while this server runs; every run is checked against the wallet caps and simulated before it is signed, and a run over a cap is skipped and recorded. omega_strategy_list / _status show progress, omega_strategy_cancel stops one.
Paid APIs: omega_pay_request fetches an https URL and, when it answers 402 with x402 payment requirements, pays in USDC on Base from the agent wallet (only to recipients the owner allowlisted, never more than maxAmount or the caps) and retries with the proof.`;

export const HOSTED_INSTRUCTIONS = `
This is the hosted Omega server: it has no signing tools and never sees a key. The agent's own wallet signs what the build tools return. For an agent key kept on the agent's machine, run the local server (npx -y @omegavaultrh/mcp) with OMEGA_AGENT_SIGNER=1.`;

/** The message a caller sees for a failed tool: refusals verbatim, anything else as its first line only (no stack). */
export function formatToolError(e: unknown): string {
  if (e instanceof ToolError || e instanceof AgentWalletError || e instanceof AgentSignerError) return e.message;
  return `Could not complete this: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`;
}

const def = <S extends z.ZodRawShape>(d: OmegaToolDefinition<S>) => d as unknown as AnyOmegaToolDefinition;

const token = z.string().min(1).max(64).describe('ETH, WETH, USDG, OMEGA, or the token’s 0x address (other tokens only by address)');
const address = z.string().min(42).max(42).describe('0x address');
const agentWalletIn = address.optional().describe('Optional Omega agent wallet: the swap is built for the wallet (it pays and receives) and wrapped in one execute transaction that `account`, the agent key, signs. Pre-checked against the wallet caps and allowlist.');
const chainIdIn = z.number().int().positive().describe('Destination chain id, e.g. 1 Ethereum, 8453 Base, 42161 Arbitrum One, 10 OP Mainnet');
const bridgeIn = {
  account: address.describe('The Robinhood Chain account that deposits and signs'),
  destinationChainId: chainIdIn,
  asset: z.enum(['ETH', 'WETH', 'USDG']).describe('What leaves Robinhood Chain. USDG arrives as USDC.'),
  amount: z.string().describe('Amount as a decimal, e.g. "0.01"'),
  recipient: address.optional().describe('Who receives on the destination chain. Default: the same account (required for smart accounts).'),
};
const bridgeBuildIn = { ...bridgeIn, agentWallet: address.optional().describe('Optional Omega agent wallet that deposits (account = the agent key). recipient is then required and must be allowlisted in the wallet.') };
const agentChain = z.union([z.literal(4663), z.literal(8453)]).optional().describe('4663 Robinhood Chain (default) or 8453 Base');
const capIn = z.object({ asset: z.string().min(1).max(64).describe('ETH, a pinned symbol (4663) or the token address'), perTx: z.string().describe('Most the agent may move in one transaction, decimal'), perPeriod: z.string().describe('Most per period, decimal'), periodHours: z.number().min(1).max(8760).optional().describe('Default 24') });

const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: true } as const;
const signs = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;
/** Local strategy reads: no chain access, but offered only with the signer (kind 'sign'). */
const localRead = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
const strategySym = z.string().min(2).max(8).describe('ETH, WETH, USDC (Base) or USDG / OMEGA (4663)');

/** Every Omega tool, the signing ones last. */
export const OMEGA_TOOL_DEFINITIONS: readonly AnyOmegaToolDefinition[] = Object.freeze([
  def({
    name: 'omega_overview',
    title: 'What Omega is and what agents can do',
    description: 'Omega on Robinhood Chain: contracts, live swap fees, $OMEGA, the pinned tokens and what each tool does. Call this first.',
    inputSchema: {},
    annotations: readOnly,
    kind: 'read',
    run: (t) => t.overview(),
  }),
  def({
    name: 'omega_token_info',
    title: 'Token details and risk',
    description: 'Name, symbol, decimals and a risk summary for a token.',
    inputSchema: { token },
    annotations: readOnly,
    kind: 'read',
    run: (t, i) => t.tokenInfo(i.token),
  }),
  def({
    name: 'omega_token_risk',
    title: 'Full token risk check',
    description: 'Checks a token before buying it: whether it can be sold, owner powers (mint, pause, blacklist, fees), proxy upgrades, liquidity depth. Levels: low, medium, high, blocked.',
    inputSchema: { token },
    annotations: readOnly,
    kind: 'read',
    run: (t, i) => t.tokenRisk(i.token),
  }),
  def({
    name: 'omega_balances',
    title: 'Balances',
    description: 'ETH and token balances of an address (default: ETH, WETH, USDG, OMEGA).',
    inputSchema: { owner: address, tokens: z.array(token).max(20).optional() },
    annotations: readOnly,
    kind: 'read',
    run: (t, i) => t.balances(i.owner, i.tokens),
  }),
  def({
    name: 'omega_swap_quote',
    title: 'Swap price with the Omega fee',
    description: 'Best route through the Omega swap contract (Uniswap v2/v3/v4, Pons) for an exact input amount, with the Omega fee, minimum received and price impact. Read-only.',
    inputSchema: { tokenIn: token, tokenOut: token, amount: z.string().describe('Amount of tokenIn as a decimal, e.g. "0.05"'), slippageBps: z.number().int().min(1).max(500).optional().describe('Default 50 (0.5%)') },
    annotations: readOnly,
    kind: 'read',
    run: (t, i) => t.swapQuote(i),
  }),
  def({
    name: 'omega_swap_build',
    title: 'Build an Omega swap (unsigned)',
    description: 'Unsigned transactions for a swap through the Omega swap contract: an exact-amount approval when needed, then the swap. Every check is run on the built transaction; risky tokens are refused (high-risk ones need acknowledgeRisk). The account must sign and send them in order. Valid 10 minutes.',
    inputSchema: { account: address.describe('The address that will sign and receive'), tokenIn: token, tokenOut: token, amount: z.string(), slippageBps: z.number().int().min(1).max(500).optional(), acknowledgeRisk: z.boolean().optional().describe('Set true only after reading the high-risk warnings with the user'), agentWallet: agentWalletIn },
    annotations: readOnly,
    kind: 'build',
    run: (t, i) => t.swapBuild(i),
  }),
  def({
    name: 'omega_analyze_transaction',
    title: 'Check a transaction before signing',
    description: 'Decodes and simulates any transaction on Robinhood Chain and flags drains, unlimited approvals, lookalike addresses and failed simulations. Run it on every transaction you did not build with Omega.',
    inputSchema: { from: address, to: address, data: z.string().optional(), value: z.string().optional().describe('wei, decimal') },
    annotations: readOnly,
    kind: 'read',
    run: (t, i) => t.analyzeTransaction(i),
  }),
  def({
    name: 'omega_hoodlock_locks',
    title: 'HoodLock locks',
    description: 'Token locks an address owns on HoodLock.',
    inputSchema: { owner: address },
    annotations: readOnly,
    kind: 'read',
    run: (t, i) => t.hoodlockLocks(i.owner),
  }),
  def({
    name: 'omega_bridge_quote',
    title: 'Bridge quote (Across) with the Omega fee',
    description: 'Across quote from Robinhood Chain to another chain: what arrives, every fee (Across relayer and LP fees, the relayer fee floor, the Omega Across fee), the expected arrival time and the fill deadline. Read-only.',
    inputSchema: bridgeIn,
    annotations: readOnly,
    kind: 'read',
    run: (t, i) => t.bridgeQuote(i),
  }),
  def({
    name: 'omega_bridge_build',
    title: 'Build an Across bridge deposit (unsigned)',
    description: 'Unsigned transactions for an Across bridge out of Robinhood Chain, built by Omega (never taken from the Across API) and checked field by field: an exact approval when needed, then the deposit through the Omega Across contract. Refuses on any failed check, a short balance or a failed simulation.',
    inputSchema: bridgeBuildIn,
    annotations: readOnly,
    kind: 'build',
    run: (t, i) => t.bridgeBuild(i),
  }),
  def({
    name: 'omega_send_build',
    title: 'Build a send (unsigned) with recipient checks',
    description: 'Unsigned ETH or token transfer. Before building it refuses mistyped checksums, burn addresses and token contracts as recipients, flags contracts, and compares the recipient with the addresses this account sent to before (Blockscout history), knownRecipients and Omega’s known contracts to catch look-alike (address-poisoning) addresses. Look-alikes need acknowledgeWarnings. Checks the balance covers amount and gas.',
    inputSchema: {
      account: address.describe('The sending account'),
      to: address.describe('Recipient'),
      token,
      amount: z.string().describe('Amount as a decimal'),
      knownRecipients: z.array(address).max(200).optional().describe('Addresses the user trusts (their address book). Used with the account history to catch look-alikes.'),
      acknowledgeWarnings: z.boolean().optional().describe('Set true only after the user confirmed a look-alike recipient character by character'),
      agentWallet: address.optional().describe('Optional Omega agent wallet that pays (account = the agent key); the recipient must be allowlisted in the wallet.'),
    },
    annotations: readOnly,
    kind: 'build',
    run: (t, i) => t.sendBuild(i),
  }),
  def({
    name: 'omega_approvals_scan',
    title: 'Token approvals of an address',
    description: 'Who can spend this address’s tokens right now: every ERC-20 approval (explorer history, amounts read on chain), flagged when unlimited, to a contract Omega does not know, or to a non-contract. Read-only.',
    inputSchema: { owner: address, source: z.enum(['explorer', 'rpc']).optional().describe('explorer (default): whole history via Blockscout. rpc: recent blocks only, over the RPC.'), blocks: z.number().int().min(1000).max(6_000_000).optional().describe('rpc only: how many recent blocks (default 250000, about 7 hours)') },
    annotations: readOnly,
    kind: 'read',
    run: (t, i) => t.approvalsScan(i),
  }),
  def({
    name: 'omega_revoke_build',
    title: 'Build approval revokes (unsigned)',
    description: 'Unsigned approve(spender, 0) (or setApprovalForAll false) transactions for the given token/spender pairs, after reading each allowance; pairs already at 0 are skipped. Each is simulated from the owner.',
    inputSchema: { owner: address, approvals: z.array(z.object({ token: address, spender: address, kind: z.enum(['erc20', 'operator']).optional() })).min(1).max(20) },
    annotations: readOnly,
    kind: 'build',
    run: (t, i) => t.revokeBuild(i),
  }),
  def({
    name: 'omega_hoodlock_build',
    title: 'Build a HoodLock lock, extend or withdraw (unsigned)',
    description: 'Unsigned HoodLock transactions with the terms to show the user. lock: exact approval when needed, the Omega fee transfer when charged, then lock (value = HoodLock’s ETH fee). extend: a later unlock time (never shorter). withdraw: after unlock, to the owner. Any failed pre-flight check is a refusal.',
    inputSchema: {
      account: address.describe('The signer (lock owner for extend and withdraw)'),
      action: z.enum(['lock', 'extend', 'withdraw']),
      token: token.optional().describe('lock: the ERC-20 to lock (ETH is not lockable; use WETH)'),
      amount: z.string().optional().describe('lock: amount as a decimal'),
      unlockTime: z.string().optional().describe('lock / extend: unix seconds or ISO date-time with zone, e.g. 2027-06-30T12:00:00Z'),
      lockId: z.string().regex(/^\d{1,12}$/).optional().describe('extend / withdraw: the lock id'),
    },
    annotations: readOnly,
    kind: 'build',
    run: (t, i) => t.hoodlockBuild(i),
  }),
  def({
    name: 'omega_stealth_send_build',
    title: 'Build a private (stealth) send (unsigned)',
    description: 'Pays a fresh one-time stealth address of the recipient (ERC-5564) and announces it so only they can find it. recipient: their stealth meta-address (st:eth:0x…) or an account that registered one (ERC-6538). Through the Omega send contract (one transaction, Omega fee) when live. Sender, token and amount stay public.',
    inputSchema: { account: address.describe('The sending account'), recipient: z.string().min(42).max(300).describe('st:eth:0x… meta-address or a registered 0x account'), token, amount: z.string() },
    annotations: readOnly,
    kind: 'build',
    run: (t, i) => t.stealthSendBuild(i),
  }),
  def({
    name: 'omega_vault_read',
    title: 'Read an Omega vault',
    description: 'State of an Omega quantum-resistant vault: whether an Omega factory made it, balances, active devices, recovery delay, any pending recovery, the withdrawal fee and how withdrawals are signed (on the user’s device only). Read-only.',
    inputSchema: { vault: address },
    annotations: readOnly,
    kind: 'read',
    run: (t, i) => t.vaultRead({ vault: i.vault }),
  }),
  def({
    name: 'omega_agent_wallet_read',
    title: 'Read an Omega agent wallet',
    description: 'An agent wallet’s owner, agents and their expiry, pause state, per-asset caps with what is left now (per transaction and in the current window), allowed calls, spenders and recipients. Read-only.',
    inputSchema: { wallet: address, chainId: agentChain },
    annotations: readOnly,
    kind: 'read',
    run: (t, i) => t.agentWalletRead(i),
  }),
  def({
    name: 'omega_agent_wallet_build',
    title: 'Build owner transactions for an agent wallet (unsigned)',
    description: 'Unsigned transactions for the OWNER of an Omega agent wallet: create (an agent key, caps per asset, recipients; default allowed calls are the Omega swap router, Across and send contracts), setCap, removeCap, setAgent, revokeAgent, pause, unpause, setRecipient, withdraw. The owner signs; the agent key never does.',
    inputSchema: {
      action: z.enum(['create', 'setCap', 'removeCap', 'setAgent', 'revokeAgent', 'pause', 'unpause', 'setRecipient', 'withdraw']),
      owner: address.describe('The owner (a person’s wallet or a Safe) that will sign'),
      chainId: agentChain,
      wallet: address.optional().describe('Every action but create: the agent wallet'),
      agent: address.optional().describe('create / setAgent / revokeAgent: the agent key'),
      agentValidDays: z.number().positive().max(3650).optional().describe('create / setAgent: days until the agent key expires (default 30)'),
      caps: z.array(capIn).min(1).max(16).optional().describe('create: caps per asset'),
      recipients: z.array(address).max(32).optional().describe('create: who the agent may pay or bridge to (default: the owner)'),
      salt: z.string().max(64).optional().describe('create: a label that makes the address reproducible'),
      fundEth: z.string().optional().describe('create: ETH to send to the new wallet, decimal'),
      asset: z.string().max(64).optional().describe('setCap / removeCap / withdraw: ETH, pinned symbol or token address'),
      perTx: z.string().optional(),
      perPeriod: z.string().optional(),
      periodHours: z.number().min(1).max(8760).optional(),
      recipient: address.optional().describe('setRecipient'),
      allowed: z.boolean().optional().describe('setRecipient: false removes'),
      amount: z.string().optional().describe('withdraw: decimal or "all" (default all)'),
      to: address.optional().describe('withdraw: default the owner'),
    },
    annotations: readOnly,
    kind: 'build',
    run: (t, i) => t.agentWalletBuild(i),
  }),
  def({
    name: 'omega_agent_key_create',
    title: 'Create this agent’s own key (local, encrypted)',
    description: 'Generates an agent key on this machine and stores it encrypted (keystore v3, scrypt). Returns only the address; the key is never shown. Then the owner creates an agent wallet for it and sends it a little ETH for gas.',
    inputSchema: {},
    annotations: { ...signs, idempotentHint: false },
    kind: 'sign',
    run: async (t) => t.agentKeyCreate(),
  }),
  def({
    name: 'omega_agent_execute',
    title: 'Sign and send an agent wallet transaction',
    description: 'Signs with the local agent key and sends ONE execute transaction to an Omega agent wallet (as returned by omega_swap_build / omega_bridge_build / omega_send_build with agentWallet), after checking that the wallet was made by the Omega factory, lists this key as an active agent, allows every call and has the caps left, and after a successful simulation. Signs nothing else.',
    inputSchema: { agentWallet: address, chainId: agentChain, agent: address.optional().describe('Which local key (default: the only one)'), transaction: z.object({ to: address, data: z.string().max(200_000), value: z.string().optional(), chainId: z.number().int().optional() }) },
    annotations: signs,
    kind: 'sign',
    run: (t, i) => t.agentExecute(i),
  }),
  def({
    name: 'omega_strategy_create',
    title: 'Start a strategy in an agent wallet (DCA, limit order, rebalance)',
    description:
      'Runs while this MCP server runs, signed by the local agent key inside the agent wallet’s on-chain caps, through the Omega swap router. dca: buy `buy` with amountPerRun of `sell` every everyMinutes until totalAmount, maxRuns or endAt. limit: sell `amount` of `sell` once the router quote gives at least minPrice `buy` per 1 `sell` (the output is enforced on chain), until expiresAt. rebalance: keep assets (ETH and the dollar token, plus OMEGA on 4663) at targetPercent within bandPercent, checked every everyMinutes; trades are cut to the cap left. Each run is pre-checked (policy, caps, simulation) and recorded before it is sent, so a restart never sends a run twice.',
    inputSchema: {
      kind: z.enum(['dca', 'limit', 'rebalance']),
      chainId: agentChain,
      wallet: address.describe('The Omega agent wallet'),
      agent: address.optional().describe('Which local agent key (default: the only one)'),
      sell: strategySym.optional(),
      buy: strategySym.optional(),
      amountPerRun: z.string().max(40).optional().describe('dca: amount of sell per run, decimal'),
      everyMinutes: z.number().min(1).max(43_200).optional().describe('dca / rebalance: minutes between runs (default 60)'),
      totalAmount: z.string().max(40).optional().describe('dca: stop after selling this much in total'),
      maxRuns: z.number().int().min(1).max(100_000).optional().describe('dca: stop after this many successful runs'),
      endAt: z.string().max(40).optional().describe('dca / rebalance: stop at this time (unix seconds or ISO with zone)'),
      amount: z.string().max(40).optional().describe('limit: amount of sell, decimal'),
      minPrice: z.string().max(40).optional().describe('limit: least units of buy per 1 sell, decimal'),
      expiresAt: z.string().max(40).optional().describe('limit: required, at most 30 days ahead'),
      checkEveryMinutes: z.number().min(1).max(1440).optional().describe('limit: how often to check the price (default 1)'),
      assets: z.array(strategySym).min(2).max(3).optional().describe('rebalance: default ETH and the dollar token'),
      targetPercent: z.array(z.number().min(0).max(100)).min(2).max(3).optional().describe('rebalance: one per asset, adding up to 100'),
      bandPercent: z.number().min(0.5).max(50).optional().describe('rebalance: allowed drift in percentage points (default 5)'),
      minTrade: z.string().max(40).optional().describe('rebalance: smallest trade worth making, in the dollar token (default 1)'),
      slippageBps: z.number().int().min(1).max(500).optional().describe('Default 50'),
      startAt: z.string().max(40).optional().describe('First run (default now)'),
    },
    annotations: { ...signs, idempotentHint: false },
    kind: 'sign',
    run: (t, i) => t.strategyCreate(i as never),
  }),
  def({
    name: 'omega_strategy_list',
    title: 'List strategies',
    description: 'Every local strategy with its status, runs and next run.',
    inputSchema: {},
    annotations: localRead,
    kind: 'sign',
    run: (t) => t.strategyList(),
  }),
  def({
    name: 'omega_strategy_status',
    title: 'Strategy status',
    description: 'One strategy: parameters, progress, the last runs (with transaction hashes and refusals) and a transaction being tracked.',
    inputSchema: { id: z.string().min(1).max(40) },
    annotations: localRead,
    kind: 'sign',
    run: (t, i) => t.strategyStatus(i),
  }),
  def({
    name: 'omega_strategy_cancel',
    title: 'Cancel a strategy',
    description: 'Stops a strategy: no new run is signed. A transaction already signed is still tracked to its end.',
    inputSchema: { id: z.string().min(1).max(40) },
    annotations: { ...signs, idempotentHint: true },
    kind: 'sign',
    run: (t, i) => t.strategyCancel(i),
  }),
  def({
    name: 'omega_pay_request',
    title: 'Fetch a URL and pay for it per call (HTTP 402, x402)',
    description:
      'GET or POST an https URL. If it answers 402 with x402 payment requirements (USDC on Base), pays from the agent wallet with a direct USDC transfer, only to a recipient the owner allowlisted and never more than maxAmount or the wallet caps, then retries with the proof (the transaction hash) and returns the response. Providers that accept only signed authorizations (EIP-3009) will not accept it: a contract wallet cannot sign those. A payment the server did not accept is reused for the same request, never paid twice. Private and local addresses are refused; responses are size- and time-limited.',
    inputSchema: {
      url: z.string().min(9).max(2048),
      agentWallet: address.describe('The Omega agent wallet on Base that pays'),
      maxAmount: z.string().max(20).describe('Most to pay for this call, USDC decimal, e.g. "0.05"'),
      method: z.enum(['GET', 'POST']).optional(),
      body: z.string().max(65_536).optional().describe('POST body (default content-type application/json)'),
      headers: z.record(z.string(), z.string().max(1024)).optional().describe('Extra request headers (no auth, cookie or payment headers)'),
      agent: address.optional(),
      maxResponseBytes: z.number().int().min(1024).max(1_048_576).optional().describe('Default 262144'),
      timeoutMs: z.number().int().min(1000).max(30_000).optional().describe('Default 15000'),
    },
    annotations: { ...signs, idempotentHint: false },
    kind: 'sign',
    run: (t, i) => t.payRequest(i as never),
  }),
]);

/** Names of the tools that never sign: what a hosted server may offer. */
export const UNSIGNED_TOOL_NAMES: readonly string[] = Object.freeze(OMEGA_TOOL_DEFINITIONS.filter((d) => d.kind !== 'sign').map((d) => d.name));

/** The definitions to offer: the read and build tools, plus the signing tools only when `signer` is true. */
export function omegaToolDefinitions(opts: { signer?: boolean } = {}): AnyOmegaToolDefinition[] {
  return OMEGA_TOOL_DEFINITIONS.filter((d) => d.kind !== 'sign' || opts.signer === true);
}
