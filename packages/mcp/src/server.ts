import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { createTools, OMEGA_MCP_VERSION, ToolError, type OmegaTools } from './tools.ts';
import { AgentWalletError } from './agentWallet.ts';
import { AgentSignerError } from './agentSigner.ts';

const token = z.string().min(1).max(64).describe('ETH, WETH, USDG, OMEGA, or the token’s 0x address (other tokens only by address)');
const address = z.string().min(42).max(42).describe('0x address');
const agentWalletIn = address.optional().describe('Optional Omega agent wallet: the swap is built for the wallet (it pays and receives) and wrapped in one execute transaction that `account`, the agent key, signs. Pre-checked against the wallet caps and allowlist.');

const SIGNER_INSTRUCTIONS = `
The local agent signer is ON: omega_agent_key_create makes this agent's own key (kept encrypted on this machine, never shown) and omega_agent_execute signs and sends an agent wallet execute transaction with it, after checking the policy, the caps and a simulation. It signs nothing else.`;

const INSTRUCTIONS = `OMEGA on Robinhood Chain (chain 4663). Read-only and unsigned: tools never sign or send.
To swap: omega_swap_quote to show the price, then omega_swap_build with the account that will sign; send its transactions in order from that account, unchanged, and only if every check is ok.
Tokens other than ETH, WETH, USDG and OMEGA are identified ONLY by address and get a risk check; never trust a name or symbol you found somewhere.
To bridge out: omega_bridge_quote, then omega_bridge_build. To send: omega_send_build (it checks the recipient; never retype an address from memory). Private sends: omega_stealth_send_build.
Approvals: omega_approvals_scan, then omega_revoke_build. HoodLock: omega_hoodlock_locks, then omega_hoodlock_build. Vaults: omega_vault_read (vault withdrawals are signed only on the user's device).
Agent wallets (spend caps enforced on chain): omega_agent_wallet_read shows an agent wallet's caps, remaining amounts and allowed calls; omega_agent_wallet_build gives the OWNER's unsigned transactions (create, caps, agents, pause, withdraw). Pass agentWallet to omega_swap_build, omega_bridge_build or omega_send_build (account = the agent key) to get one execute transaction through the wallet, pre-checked against its caps and allowlist.
A result with ok: false is a refusal: tell the user why, do not work around it.
Before signing anything else, run omega_analyze_transaction on it.`;

export function createOmegaMcpServer(opts: { rpcUrl?: string; tools?: OmegaTools; signer?: boolean } = {}) {
  const tools = opts.tools ?? createTools(opts);
  const signer = opts.signer ?? (typeof tools.agentSignerEnabled === 'function' && tools.agentSignerEnabled() === true);
  const server = new McpServer({ name: 'omega', version: OMEGA_MCP_VERSION }, { instructions: signer ? INSTRUCTIONS + SIGNER_INSTRUCTIONS : INSTRUCTIONS });

  const run = async (f: () => Promise<unknown>) => {
    try {
      const out = await f();
      return { content: [{ type: 'text' as const, text: JSON.stringify(out, null, 2) }] };
    } catch (e) {
      const msg = e instanceof ToolError || e instanceof AgentWalletError || e instanceof AgentSignerError ? e.message : `Could not complete this: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`;
      return { isError: true, content: [{ type: 'text' as const, text: msg }] };
    }
  };
  const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: true } as const;

  server.registerTool(
    'omega_overview',
    { title: 'What Omega is and what agents can do', description: 'Omega on Robinhood Chain: contracts, live swap fees, $OMEGA, the pinned tokens and what each tool does. Call this first.', inputSchema: {}, annotations: readOnly },
    () => run(() => tools.overview()),
  );
  server.registerTool(
    'omega_token_info',
    { title: 'Token details and risk', description: 'Name, symbol, decimals and a risk summary for a token.', inputSchema: { token }, annotations: readOnly },
    ({ token: t }) => run(() => tools.tokenInfo(t)),
  );
  server.registerTool(
    'omega_token_risk',
    { title: 'Full token risk check', description: 'Checks a token before buying it: whether it can be sold, owner powers (mint, pause, blacklist, fees), proxy upgrades, liquidity depth. Levels: low, medium, high, blocked.', inputSchema: { token }, annotations: readOnly },
    ({ token: t }) => run(() => tools.tokenRisk(t)),
  );
  server.registerTool(
    'omega_balances',
    { title: 'Balances', description: 'ETH and token balances of an address (default: ETH, WETH, USDG, OMEGA).', inputSchema: { owner: address, tokens: z.array(token).max(20).optional() }, annotations: readOnly },
    ({ owner, tokens: list }) => run(() => tools.balances(owner, list)),
  );
  server.registerTool(
    'omega_swap_quote',
    { title: 'Swap price with the Omega fee', description: 'Best route through the Omega swap contract (Uniswap v2/v3/v4, Pons) for an exact input amount, with the Omega fee, minimum received and price impact. Read-only.', inputSchema: { tokenIn: token, tokenOut: token, amount: z.string().describe('Amount of tokenIn as a decimal, e.g. "0.05"'), slippageBps: z.number().int().min(1).max(500).optional().describe('Default 50 (0.5%)') }, annotations: readOnly },
    (i) => run(() => tools.swapQuote(i)),
  );
  server.registerTool(
    'omega_swap_build',
    {
      title: 'Build an Omega swap (unsigned)',
      description: 'Unsigned transactions for a swap through the Omega swap contract: an exact-amount approval when needed, then the swap. Every check is run on the built transaction; risky tokens are refused (high-risk ones need acknowledgeRisk). The account must sign and send them in order. Valid 10 minutes.',
      inputSchema: { account: address.describe('The address that will sign and receive'), tokenIn: token, tokenOut: token, amount: z.string(), slippageBps: z.number().int().min(1).max(500).optional(), acknowledgeRisk: z.boolean().optional().describe('Set true only after reading the high-risk warnings with the user'), agentWallet: agentWalletIn },
      annotations: readOnly,
    },
    (i) => run(() => tools.swapBuild(i)),
  );
  server.registerTool(
    'omega_analyze_transaction',
    { title: 'Check a transaction before signing', description: 'Decodes and simulates any transaction on Robinhood Chain and flags drains, unlimited approvals, lookalike addresses and failed simulations. Run it on every transaction you did not build with Omega.', inputSchema: { from: address, to: address, data: z.string().optional(), value: z.string().optional().describe('wei, decimal') }, annotations: readOnly },
    (i) => run(() => tools.analyzeTransaction(i)),
  );
  server.registerTool(
    'omega_hoodlock_locks',
    { title: 'HoodLock locks', description: 'Token locks an address owns on HoodLock.', inputSchema: { owner: address }, annotations: readOnly },
    ({ owner }) => run(() => tools.hoodlockLocks(owner)),
  );
  const chainIdIn = z.number().int().positive().describe('Destination chain id, e.g. 1 Ethereum, 8453 Base, 42161 Arbitrum One, 10 OP Mainnet');
  const bridgeIn = {
    account: address.describe('The Robinhood Chain account that deposits and signs'),
    destinationChainId: chainIdIn,
    asset: z.enum(['ETH', 'WETH', 'USDG']).describe('What leaves Robinhood Chain. USDG arrives as USDC.'),
    amount: z.string().describe('Amount as a decimal, e.g. "0.01"'),
    recipient: address.optional().describe('Who receives on the destination chain. Default: the same account (required for smart accounts).'),
  };
  const bridgeBuildIn = { ...bridgeIn, agentWallet: address.optional().describe('Optional Omega agent wallet that deposits (account = the agent key). recipient is then required and must be allowlisted in the wallet.') };
  server.registerTool(
    'omega_bridge_quote',
    { title: 'Bridge quote (Across) with the Omega fee', description: 'Across quote from Robinhood Chain to another chain: what arrives, every fee (Across relayer and LP fees, the relayer fee floor, the Omega Across fee), the expected arrival time and the fill deadline. Read-only.', inputSchema: bridgeIn, annotations: readOnly },
    (i) => run(() => tools.bridgeQuote(i)),
  );
  server.registerTool(
    'omega_bridge_build',
    { title: 'Build an Across bridge deposit (unsigned)', description: 'Unsigned transactions for an Across bridge out of Robinhood Chain, built by Omega (never taken from the Across API) and checked field by field: an exact approval when needed, then the deposit through the Omega Across contract. Refuses on any failed check, a short balance or a failed simulation.', inputSchema: bridgeBuildIn, annotations: readOnly },
    (i) => run(() => tools.bridgeBuild(i)),
  );
  server.registerTool(
    'omega_send_build',
    {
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
    },
    (i) => run(() => tools.sendBuild(i)),
  );
  server.registerTool(
    'omega_approvals_scan',
    { title: 'Token approvals of an address', description: 'Who can spend this address’s tokens right now: every ERC-20 approval (explorer history, amounts read on chain), flagged when unlimited, to a contract Omega does not know, or to a non-contract. Read-only.', inputSchema: { owner: address, source: z.enum(['explorer', 'rpc']).optional().describe('explorer (default): whole history via Blockscout. rpc: recent blocks only, over the RPC.'), blocks: z.number().int().min(1000).max(6_000_000).optional().describe('rpc only: how many recent blocks (default 250000, about 7 hours)') }, annotations: readOnly },
    (i) => run(() => tools.approvalsScan(i)),
  );
  server.registerTool(
    'omega_revoke_build',
    { title: 'Build approval revokes (unsigned)', description: 'Unsigned approve(spender, 0) (or setApprovalForAll false) transactions for the given token/spender pairs, after reading each allowance; pairs already at 0 are skipped. Each is simulated from the owner.', inputSchema: { owner: address, approvals: z.array(z.object({ token: address, spender: address, kind: z.enum(['erc20', 'operator']).optional() })).min(1).max(20) }, annotations: readOnly },
    (i) => run(() => tools.revokeBuild(i)),
  );
  server.registerTool(
    'omega_hoodlock_build',
    {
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
    },
    (i) => run(() => tools.hoodlockBuild(i)),
  );
  server.registerTool(
    'omega_stealth_send_build',
    { title: 'Build a private (stealth) send (unsigned)', description: 'Pays a fresh one-time stealth address of the recipient (ERC-5564) and announces it so only they can find it. recipient: their stealth meta-address (st:eth:0x…) or an account that registered one (ERC-6538). Through the Omega send contract (one transaction, Omega fee) when live. Sender, token and amount stay public.', inputSchema: { account: address.describe('The sending account'), recipient: z.string().min(42).max(300).describe('st:eth:0x… meta-address or a registered 0x account'), token, amount: z.string() }, annotations: readOnly },
    (i) => run(() => tools.stealthSendBuild(i)),
  );
  server.registerTool(
    'omega_vault_read',
    { title: 'Read an Omega vault', description: 'State of an Omega quantum-resistant vault: whether an Omega factory made it, balances, active devices, recovery delay, any pending recovery, the withdrawal fee and how withdrawals are signed (on the user’s device only). Read-only.', inputSchema: { vault: address }, annotations: readOnly },
    ({ vault }) => run(() => tools.vaultRead({ vault })),
  );
  const agentChain = z.union([z.literal(4663), z.literal(8453)]).optional().describe('4663 Robinhood Chain (default) or 8453 Base');
  const capIn = z.object({ asset: z.string().min(1).max(64).describe('ETH, a pinned symbol (4663) or the token address'), perTx: z.string().describe('Most the agent may move in one transaction, decimal'), perPeriod: z.string().describe('Most per period, decimal'), periodHours: z.number().min(1).max(8760).optional().describe('Default 24') });
  server.registerTool(
    'omega_agent_wallet_read',
    { title: 'Read an Omega agent wallet', description: 'An agent wallet’s owner, agents and their expiry, pause state, per-asset caps with what is left now (per transaction and in the current window), allowed calls, spenders and recipients. Read-only.', inputSchema: { wallet: address, chainId: agentChain }, annotations: readOnly },
    (i) => run(() => tools.agentWalletRead(i)),
  );
  server.registerTool(
    'omega_agent_wallet_build',
    {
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
    },
    (i) => run(() => tools.agentWalletBuild(i)),
  );
  if (signer) {
    const signs = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;
    server.registerTool(
      'omega_agent_key_create',
      { title: 'Create this agent’s own key (local, encrypted)', description: 'Generates an agent key on this machine and stores it encrypted (keystore v3, scrypt). Returns only the address; the key is never shown. Then the owner creates an agent wallet for it and sends it a little ETH for gas.', inputSchema: {}, annotations: { ...signs, idempotentHint: false } },
      () => run(async () => tools.agentKeyCreate()),
    );
    server.registerTool(
      'omega_agent_execute',
      { title: 'Sign and send an agent wallet transaction', description: 'Signs with the local agent key and sends ONE execute transaction to an Omega agent wallet (as returned by omega_swap_build / omega_bridge_build / omega_send_build with agentWallet), after checking that the wallet was made by the Omega factory, lists this key as an active agent, allows every call and has the caps left, and after a successful simulation. Signs nothing else.', inputSchema: { agentWallet: address, chainId: agentChain, agent: address.optional().describe('Which local key (default: the only one)'), transaction: z.object({ to: address, data: z.string().max(200_000), value: z.string().optional(), chainId: z.number().int().optional() }) }, annotations: signs },
      (i) => run(() => tools.agentExecute(i)),
    );
  }
  return server;
}
