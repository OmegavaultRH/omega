/** Agent wallets, owner side in the web app: assets per network, the owner's wallets, preparing a transaction, the MCP snippet. */
import { describe, expect, it } from 'vitest';
import { createPublicClient, custom, encodeAbiParameters, encodeErrorResult, encodeEventTopics, getAddress, type Address, type Hex } from 'viem';
import { AGENT_ETH_ASSET, AGENT_GAS_LIMIT_CAP, AGENT_WALLET_ABI, buildAgentOwnerTx } from '@omega/chain';
import { AGENT_NOTE_SETTLE_MS, agentWalletRisk, agentNoteViews, agentWalletHintsStore, creationBlockOf, droppableAgentNote, pendingAgentProposals, rememberCreationBlock, rememberRequestTx, requestTxsOf, withoutAgentNotes, agentAssets, agentNotePools, makeAgentNotes, withAgentNotes, forgetAgentWallet, knownAgentWallets, knownAgentWalletsStore, mcpSnippet, ownerAgentWallets, prepareOwnerTx, rememberAgentWallet } from './agentWallets.ts';

const OWNER = getAddress('0x1111111111111111111111111111111111111111');
const WALLET = getAddress('0x4444444444444444444444444444444444444444');
const W2 = getAddress('0x6666666666666666666666666666666666666666');

describe('assets per network', () => {
  it('Base: ETH, USDC, WETH; Robinhood Chain: ETH and its verified tokens (no USDC there)', () => {
    expect(agentAssets(8453).map((a) => a.symbol)).toEqual(['ETH', 'USDC', 'WETH']);
    const rh = agentAssets(4663).map((a) => a.symbol);
    expect(rh.slice(0, 3)).toEqual(['ETH', 'WETH', 'USDG']);
    expect(rh).not.toContain('USDC');
    expect(agentAssets(8453)[0]).toEqual({ address: AGENT_ETH_ASSET, symbol: 'ETH', decimals: 18 });
  });
});

describe('wallets this browser knows', () => {
  it('remembers per network and owner, once, and forgets', () => {
    knownAgentWalletsStore.set([]);
    rememberAgentWallet(8453, OWNER, WALLET, 1);
    rememberAgentWallet(8453, OWNER.toLowerCase(), WALLET.toLowerCase(), 2);
    rememberAgentWallet(4663, OWNER, W2, 3);
    expect(knownAgentWallets(knownAgentWalletsStore.get(), 8453, OWNER)).toEqual([WALLET]);
    expect(knownAgentWallets(knownAgentWalletsStore.get(), 4663, OWNER)).toEqual([W2]);
    expect(knownAgentWallets(knownAgentWalletsStore.get(), 8453, W2)).toEqual([]);
    forgetAgentWallet(8453, OWNER, WALLET);
    expect(knownAgentWallets(knownAgentWalletsStore.get(), 8453, OWNER)).toEqual([]);
    knownAgentWalletsStore.set([]);
  });
});

describe('ownerAgentWallets', () => {
  it('factory events plus the known ones, without duplicates', async () => {
    const client = { getBlockNumber: async () => 143_437_200n, getLogs: async () => [{ args: { wallet: WALLET, owner: OWNER } }] };
    expect(await ownerAgentWallets(client as never, 4663, OWNER, [WALLET, W2])).toEqual({ wallets: [WALLET, W2], searchError: null });
  });
  it('a refused search asks the index, and keeps only wallets made by an Omega factory and owned by the owner now', async () => {
    const asked: string[] = [];
    const client = {
      getBlockNumber: async () => 73_389_700n,
      getLogs: async () => Promise.reject(Object.assign(new Error('x'), { shortMessage: 'request limit reached', code: -32011 })),
      readContract: async (q: { address: Address; functionName: string; args?: [Address] }) => (q.functionName === 'isWallet' ? q.args![0] !== W2 : q.address === WALLET ? OWNER : W2),
    };
    const index = { walletsOf: async (c: number, o: Address) => (asked.push(`${c}:${o}`), [{ wallet: WALLET, blockNumber: 73_389_650n }, { wallet: W2, blockNumber: 1n }]), requestTxs: async () => [] };
    const r = await ownerAgentWallets(client as never, 8453, OWNER, [], index);
    expect(asked).toEqual([`8453:${OWNER}`]);
    expect(r).toEqual({ wallets: [WALLET], searchError: null });
    // Where the search works, the index is not asked (the owner's address is not sent).
    const ok = { getBlockNumber: async () => 143_437_200n, getLogs: async () => [] };
    await ownerAgentWallets(ok as never, 4663, OWNER, [], index);
    expect(asked).toHaveLength(1);
  });
  it('a network that refuses the search: the known wallets and a note', async () => {
    const client = { getBlockNumber: async () => 73_389_700n, getLogs: async () => Promise.reject(Object.assign(new Error('x'), { shortMessage: 'request limit reached' })) };
    expect(await ownerAgentWallets(client as never, 8453, OWNER, [W2])).toEqual({ wallets: [W2], searchError: 'request limit reached' });
  });
});

describe('prepareOwnerTx', () => {
  const pause = buildAgentOwnerTx(8453, WALLET, { kind: 'pause' });
  it('simulates from the owner and sets a gas limit below the cap', async () => {
    let asked: { account?: Address; to?: Address } = {};
    const client = { estimateGas: async (q: { account: Address; to: Address }) => ((asked = q), 40_000n) };
    const p = await prepareOwnerTx(client as never, OWNER, pause);
    expect(asked).toMatchObject({ account: OWNER, to: WALLET });
    expect(p).toMatchObject({ chainId: 8453, to: WALLET, data: pause.data, value: 0n, gas: 82_000n, gasEstimate: 40_000n });
    expect(p.gas! < AGENT_GAS_LIMIT_CAP).toBe(true);
  });
  it('a revert comes back in plain words before the wallet opens', async () => {
    const data = encodeErrorResult({ abi: AGENT_WALLET_ABI, errorName: 'NotOwner' });
    const client = { estimateGas: async () => Promise.reject(Object.assign(new Error('execution reverted'), { cause: { data } })) };
    await expect(prepareOwnerTx(client as never, OWNER, pause)).rejects.toThrow(/This would fail: only the wallet’s owner can do this\. Nothing was sent\./);
  });
});

describe('the MCP snippet', () => {
  it('npx @omegavaultrh/mcp with the signer on, and the wallet named for the agent', () => {
    const s = mcpSnippet(8453, WALLET.toLowerCase());
    const j = JSON.parse(s.config) as { mcpServers: { omega: { command: string; args: string[]; env: Record<string, string> } } };
    expect(j.mcpServers.omega.command).toBe('npx');
    expect(j.mcpServers.omega.args).toEqual(['-y', '@omegavaultrh/mcp']);
    expect(j.mcpServers.omega.env.OMEGA_AGENT_SIGNER).toBe('1');
    expect(s.instruction).toContain(WALLET);
    expect(s.instruction).toContain('Base (chain 8453)');
    expect(mcpSnippet(4663, WALLET).instruction).toContain('Robinhood Chain (chain 4663)');
    expect(mcpSnippet(4663, WALLET).instruction).not.toContain('omega_agent_propose');
    expect(mcpSnippet(8453, WALLET, 2).instruction).toContain('omega_agent_propose');
  });
});

describe('v2: privacy notes for an agent wallet', () => {
  it('the pools a wallet may use are the classical pools it has a rule for', () => {
    const none = agentNotePools(8453, { rules: [] });
    expect(none).toEqual([]);
  });
  it('makes fresh secrets per note, kept as pending deposits; only the precommitments leave the device', () => {
    const pool = { pool: WALLET, asset: { address: AGENT_ETH_ASSET, symbol: 'ETH', decimals: 18 } };
    const { notes, precommitments } = makeAgentNotes(8453, pool, 3, 5);
    expect(notes).toHaveLength(3);
    expect(new Set(notes.map((n) => n.nullifier)).size).toBe(3);
    expect(precommitments.map(String)).toEqual(notes.map((n) => n.precommitment));
    for (const n of notes) expect(n).toMatchObject({ chainId: 8453, pool: WALLET, status: 'pending', origin: { kind: 'deposit' }, value: '0', asset: '0x0000000000000000000000000000000000000000' });
    expect(() => makeAgentNotes(8453, pool, 0)).toThrow(/1 to 32/);
    expect(() => makeAgentNotes(8453, pool, 33)).toThrow(/1 to 32/);
    const c = { v: 1 as const, notes: [notes[0]!], receiveCodes: [], intents: [], stealth: null, backedUpAt: null, changedAt: 1 };
    const next = withAgentNotes(c, notes, 9);
    expect(next.notes).toHaveLength(3);
    expect(next.changedAt).toBe(9);
  });
});

describe('v2: the agent’s notes, read on chain', () => {
  const POOL = getAddress('0x7777777777777777777777777777777777777777');
  const pool = { pool: POOL, asset: { address: AGENT_ETH_ASSET, symbol: 'ETH', decimals: 18 } };
  const chain = (registered: Set<bigint>, used: Set<bigint>) => ({
    readContract: async (q: { address: Address; functionName: string; args: [bigint] }) => (q.functionName === 'isNote' ? (q.address === WALLET ? registered.has(q.args[0]) : false) : used.has(q.args[0])),
  });
  it('lists the wallet’s notes as waiting, used, landed or unregistered; legacy notes only when registered on this wallet', async () => {
    const { notes } = makeAgentNotes(8453, pool, 4, 1_000, WALLET);
    expect(notes.every((n) => n.depositor === WALLET)).toBe(true);
    const legacy = makeAgentNotes(8453, pool, 2, 900).notes;
    const landed = { ...notes[3]!, status: 'unspent' as const };
    const c = { notes: [notes[0]!, notes[1]!, notes[2]!, landed, ...legacy] };
    const pc = (n: { precommitment: string }) => BigInt(n.precommitment);
    const v = await agentNoteViews(chain(new Set([pc(notes[0]!), pc(legacy[0]!)]), new Set([pc(notes[1]!)])) as never, 8453, WALLET, c as never);
    const byId = Object.fromEntries(v.map((x) => [x.note.id, x.state]));
    expect(byId).toEqual({ [notes[0]!.id]: 'waiting', [notes[1]!.id]: 'used', [notes[2]!.id]: 'unregistered', [landed.id]: 'landed', [legacy[0]!.id]: 'waiting' });
    // Unregistered: dropped only once taken back here or long after it was made (a setNotes may still be on its way).
    const un = v.find((x) => x.state === 'unregistered')!;
    expect(droppableAgentNote(un, 1_000 + 60_000)).toBe(false);
    expect(droppableAgentNote(un, 1_000 + 60_000, new Set([un.note.precommitment]))).toBe(true);
    expect(droppableAgentNote(un, 1_000 + AGENT_NOTE_SETTLE_MS + 1)).toBe(true);
    expect(droppableAgentNote(v.find((x) => x.state === 'waiting')!, 1e15)).toBe(false);
    expect(droppableAgentNote(v.find((x) => x.state === 'used')!, 1e15)).toBe(false);
    // Removing keeps everything that is not a pending, value-0 deposit note (a landed note keeps its secrets).
    const full = { v: 1 as const, notes: c.notes, receiveCodes: [], intents: [], stealth: null, backedUpAt: null, changedAt: 1 };
    const next = withoutAgentNotes(full as never, new Set([un.note.precommitment, landed.precommitment]), 7);
    expect(next.notes.map((n) => n.id)).toEqual(c.notes.filter((n) => n.id !== un.note.id).map((n) => n.id));
  });
});

describe('v2: requests where the network refuses event searches', () => {
  const H = `0x${'0a'.repeat(32)}` as Hex;
  it('remembers request transactions and creation blocks (the earliest)', () => {
    agentWalletHintsStore.set({ blocks: {}, requestTxs: {} });
    rememberRequestTx(8453, WALLET, `0x${'AB'.repeat(32)}`);
    rememberRequestTx(8453, WALLET, `0x${'ab'.repeat(32)}`);
    expect(requestTxsOf(agentWalletHintsStore.get(), 8453, WALLET.toLowerCase())).toEqual([`0x${'ab'.repeat(32)}`]);
    expect(() => rememberRequestTx(8453, WALLET, '0x12')).toThrow(/64 hex/);
    rememberCreationBlock(8453, WALLET, 500n);
    rememberCreationBlock(8453, WALLET, 700n);
    expect(agentWalletHintsStore.get().blocks[`8453:${WALLET.toLowerCase()}`]).toBe('500');
  });
  it('a refused search: the requests from known transactions, marked partial; the creation block is found once and kept', async () => {
    agentWalletHintsStore.set({ blocks: {}, requestTxs: {} });
    let codeReads = 0;
    const client = {
      getBlockNumber: async () => 1_000n,
      getBlock: async () => ({ number: 1_000n, timestamp: 2_000_000_000n }),
      getCode: async ({ blockNumber }: { blockNumber: bigint }) => (codeReads++, blockNumber >= 321n ? '0x60' : '0x'),
      getLogs: async () => Promise.reject(Object.assign(new Error('request limit reached'), { code: -32011 })),
      getTransactionReceipt: async () => null,
      readContract: async (q: { functionName: string; data?: Hex }) => (q.functionName === 'proposals' ? [OWNER, 0n, 0, 0n] : null),
    };
    const r = await pendingAgentProposals(client as never, 8453, WALLET, 2n, undefined, [H]);
    expect(r).toMatchObject({ proposals: [], complete: false });
    expect(r.searchError).toMatch(/request limit/);
    expect(agentWalletHintsStore.get().blocks[`8453:${WALLET.toLowerCase()}`]).toBe('321');
    const n = codeReads;
    expect(await creationBlockOf(client as never, 8453, WALLET)).toBe(321n);
    expect(codeReads).toBe(n);
  });
});

describe('wallets someone else created (security review 2026-12, SEC-A2-05)', () => {
  const STRANGER = getAddress('0x7777777777777777777777777777777777777777');
  const TX = `0x${'cd'.repeat(32)}` as Hex;
  const EV = { type: 'event', name: 'WalletCreated', inputs: [{ type: 'address', name: 'wallet', indexed: true }, { type: 'address', name: 'owner', indexed: true }, { type: 'bytes32', name: 'salt' }, { type: 'bytes32', name: 'policyHash' }] } as const;
  const client = (from: Address) =>
    createPublicClient({
      transport: custom({
        request: async ({ method }: { method: string }) => {
          if (method === 'eth_getLogs') return [{ address: getAddress('0x9B45cD136775A84525Dc3b8657cdfbFcE62e779f'), topics: encodeEventTopics({ abi: [EV], eventName: 'WalletCreated', args: { wallet: WALLET, owner: OWNER } }), data: encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }], [TX, TX]), blockNumber: '0x50', blockHash: TX, transactionHash: TX, transactionIndex: '0x0', logIndex: '0x0', removed: false }];
          if (method === 'eth_getTransactionByHash') return { hash: TX, from, to: WALLET, input: '0x', value: '0x0', nonce: '0x1', gas: '0x1', gasPrice: '0x1', blockHash: TX, blockNumber: '0x50', transactionIndex: '0x0', type: '0x0', v: '0x1b', r: '0x1', s: '0x1', chainId: '0x2105' };
          throw new Error(`unexpected ${method}`);
        },
      }),
    });
  const s = { chainId: 8453, wallet: WALLET, version: 1 as const, owner: OWNER, agents: [{ agent: STRANGER, validUntil: 1n, active: true }], recipients: [OWNER, STRANGER], rules: [], caps: [] } as never;
  it('flags a wallet created from another address, with its agents and foreign recipients', async () => {
    rememberCreationBlock(8453, WALLET, 0x50n);
    const r = await agentWalletRisk(client(STRANGER) as never, 8453, s);
    expect(r.origin.createdByOwner).toBe(false);
    expect(r.warnings[0]).toMatch(/not by you/);
    expect(r.warnings[0]).toContain(STRANGER);
  });
  it('does not flag a wallet the owner created', async () => {
    rememberCreationBlock(8453, WALLET, 0x50n);
    const r = await agentWalletRisk(client(OWNER) as never, 8453, s);
    expect(r.origin.createdByOwner).toBe(true);
    expect(r.warnings).toEqual([]);
  });
});
