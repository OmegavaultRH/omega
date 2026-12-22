/**
 * The MCP agent signer on a v2 agent wallet, end to end against REAL Base state on a local anvil fork:
 *
 *   (cd contracts && forge build src/agents/OmegaAgentWalletFactoryV2.sol) && OMEGA_FORK=1 pnpm vitest run packages/mcp/src/agentWalletV2.fork.test.ts
 *
 * Starts its own anvil (port OMEGA_FORK_V2_PORT, default 8747) forked from Base's public RPC (OMEGA_FORK_BASE_RPC to
 * change it; read-only upstream) and stops only that process. The v2 factory is deployed on the fork from the compiled
 * artifact (it is not on Base yet); the owner is anvil's public dev account 0 (never a real key). The agent key is made
 * by the MCP signer in a temporary keystore. Nothing reaches the real network.
 *
 * Covered: a batch over the caps is refused by omega_agent_execute and sent as a request by omega_agent_propose; the
 * request's status and calls are read back while the RPC refuses every event search (as Base's public RPC does), from
 * the receipt of the transaction the agent recorded; the owner approves it from omega_agent_proposal_build and exactly
 * the proposed ETH leaves; a second request is withdrawn by the agent (omega_agent_proposal_cancel).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPublicClient, createWalletClient, custom, http, parseEther, type Address, type Hex, type PublicClient } from 'viem';
import { encodeAgentExecute } from '@omega/chain';
import { createAgentTools } from './agentTools.ts';
import { forkBlockArgs } from '../../../tests/fork/forkBlock.ts';

const FORK = process.env.OMEGA_FORK === '1';
const PORT = Number(process.env.OMEGA_FORK_V2_PORT ?? 8747);
const RPC = `http://127.0.0.1:${PORT}`;
const UPSTREAM = process.env.OMEGA_FORK_BASE_RPC ?? 'https://mainnet.base.org';
const DEV = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as const;
const log = (...a: unknown[]) => console.log('[fork v2]', ...a);

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = (await r.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

describe.skipIf(!FORK)('MCP agent signer: requests above the caps on a v2 agent wallet, anvil fork of Base', () => {
  let anvil: ChildProcess | undefined;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'omega-agent-v2-fork-'));
  const client = createPublicClient({ transport: http(RPC, { timeout: 60_000 }) }) as PublicClient;
  // The same fork, but every event search refused the way Base's public RPC refuses it.
  const refusing = createPublicClient({
    transport: custom({
      request: async ({ method, params }: { method: string; params?: unknown[] }) => {
        if (method === 'eth_getLogs') throw Object.assign(new Error('request limit reached'), { code: -32011 });
        return rpc(method, params ?? []);
      },
    }, { retryCount: 0 }),
  }) as PublicClient;
  const owner = createWalletClient({ account: DEV, transport: http(RPC) });
  const env: Record<string, string> = { OMEGA_AGENT_SIGNER: '1', OMEGA_AGENT_PASSPHRASE: 'fork test passphrase', OMEGA_AGENT_KEYSTORE_DIR: path.join(dir, 'keystore'), OMEGA_AGENT_PROPOSALS_FILE: path.join(dir, 'proposals.json') };

  const ownerSend = async (tx: { to: string; data: string; value: string }) => {
    const hash = await owner.sendTransaction({ account: DEV, chain: null, to: tx.to as Address, data: tx.data as Hex, value: BigInt(tx.value) });
    const r = await client.waitForTransactionReceipt({ hash });
    expect(r.status).toBe('success');
    expect(r.gasUsed).toBeLessThan(2n ** 24n);
    return r;
  };

  beforeAll(async () => {
    if (process.env.OMEGA_FORK_EXISTING !== '1') anvil = spawn(`${process.env.HOME}/.foundry/bin/anvil`, ['--fork-url', UPSTREAM, ...forkBlockArgs(8453, UPSTREAM), '--chain-id', '8453', '--port', String(PORT), '--host', '127.0.0.1', '--silent'], { stdio: 'ignore' });
    for (let i = 0; i < 120; i++) {
      try {
        if ((await rpc('eth_chainId')) === '0x2105') break;
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    const art = JSON.parse(readFileSync(new URL('../../../contracts/out/OmegaAgentWalletFactoryV2.sol/OmegaAgentWalletFactoryV2.json', import.meta.url), 'utf8')) as { bytecode: { object: Hex } };
    const hash = await owner.sendTransaction({ account: DEV, chain: null, data: art.bytecode.object, gas: 16_000_000n });
    const r = await client.waitForTransactionReceipt({ hash });
    env.OMEGA_AGENT_WALLET_FACTORY_V2_8453 = r.contractAddress!;
    log('anvil pid', anvil?.pid ?? 'existing', 'v2 factory', r.contractAddress, 'gas', r.gasUsed);
  }, 120_000);

  afterAll(() => {
    if (anvil?.pid) process.kill(anvil.pid, 'SIGTERM');
    rmSync(dir, { recursive: true, force: true });
  });

  it('over the caps: propose, read back without event searches, owner approves; a second request withdrawn', async () => {
    const kdf = { n: 1024, r: 8, p: 1 };
    const tools = createAgentTools({ clientFor: () => client, env, kdf, receiptTimeoutMs: 60_000 });
    const blind = createAgentTools({ clientFor: () => refusing, env, kdf, receiptTimeoutMs: 60_000 });
    const key = tools.agentKeyCreate() as { address: Address };
    const built = (await tools.agentWalletBuild({ action: 'create', chainId: 8453, owner: DEV, caps: [{ asset: 'ETH', perTx: '0.01', perPeriod: '0.02', periodHours: 24 }], recipients: [DEV], fundEth: '0.5', salt: 'v2 fork' })) as { ok: boolean; version: number; wallet: Address; transactions: { to: string; data: string; value: string }[] };
    expect(built).toMatchObject({ ok: true, version: 2 });
    for (const t of built.transactions) await ownerSend(t);
    const wallet = built.wallet;
    await rpc('anvil_setBalance', [key.address, '0x2386f26fc10000']); // 0.01 ETH for gas

    // 0.1 ETH to the owner: above the 0.01 per-transaction cap.
    const batch = { ok: true, transactions: [{ step: 1, description: 'Send 0.1 ETH to the owner', to: DEV, data: '0x', value: parseEther('0.1').toString(), chainId: 8453 }] };
    const wrapped = (await tools.agentWrap(8453, key.address, wallet, batch)) as { ok: boolean; refused: string; proposal: { possible: boolean; transaction: { to: string; data: string; chainId: number }; howToSend: string } };
    expect(wrapped).toMatchObject({ ok: false, refused: 'over the cap' });
    expect(wrapped.proposal.possible).toBe(true);
    expect(wrapped.proposal.howToSend).toMatch(/omega_agent_propose/);
    const nonce = await client.getTransactionCount({ address: key.address });
    const exec = (await tools.agentExecute({ chainId: 8453, agentWallet: wallet, transaction: { to: wallet, data: encodeAgentExecute([{ target: DEV, value: parseEther('0.1'), data: '0x' }]), chainId: 8453 } })) as { ok: boolean; refused: string };
    expect(exec).toMatchObject({ ok: false, refused: 'over the cap' });
    expect(await client.getTransactionCount({ address: key.address })).toBe(nonce);

    const p = (await tools.agentPropose({ chainId: 8453, agentWallet: wallet, transaction: wrapped.proposal.transaction })) as { ok: boolean; txHash: Hex; gasUsed: bigint; request: { hash: Hex } };
    expect(p.ok).toBe(true);
    log('propose', p.txHash, 'gas', p.gasUsed);
    expect(BigInt(p.gasUsed)).toBeLessThan(2n ** 24n);

    // As on Base's public RPC: no event search at all. The request is read from the receipt the agent recorded.
    const st = (await blind.agentProposalStatus({ chainId: 8453, wallet, hash: p.request.hash })) as { ok: boolean; status: string; calls: string[] };
    expect(st).toMatchObject({ ok: true, status: 'pending' });
    expect(st.calls[0]).toMatch(/^Send 0\.1 ETH to/);
    const list = (await blind.agentWalletProposals({ chainId: 8453, wallet })) as { ok: boolean; complete: boolean; proposals: { hash: string }[] };
    expect(list.ok).toBe(true);
    expect(list.proposals.map((x) => x.hash)).toEqual([p.request.hash]);
    // The owner side does not have the agent's record: it uses the transaction the agent reports.
    const ownerSide = createAgentTools({ clientFor: () => refusing, env: { OMEGA_AGENT_WALLET_FACTORY_V2_8453: env.OMEGA_AGENT_WALLET_FACTORY_V2_8453! } });
    expect(await ownerSide.agentProposalBuild({ chainId: 8453, action: 'approve', owner: DEV, wallet, hash: p.request.hash })).toMatchObject({ ok: false, refused: 'calls not found' });
    const approve = (await ownerSide.agentProposalBuild({ chainId: 8453, action: 'approve', owner: DEV, wallet, hash: p.request.hash, txHash: p.txHash })) as { ok: boolean; transactions: { to: string; data: string; value: string }[] };
    expect(approve.ok).toBe(true);
    const before = await client.getBalance({ address: wallet });
    const ar = await ownerSend(approve.transactions[0]!);
    log('approveProposal gas', ar.gasUsed);
    expect(before - (await client.getBalance({ address: wallet }))).toBe(parseEther('0.1'));
    expect(await tools.agentProposalStatus({ chainId: 8453, wallet, txHash: p.txHash })).toMatchObject({ status: 'executed' });

    // A second request, withdrawn by the agent.
    const p2 = (await tools.agentPropose({ chainId: 8453, agentWallet: wallet, transaction: { to: wallet, data: encodeAgentExecute([{ target: DEV, value: parseEther('0.2'), data: '0x' }]), chainId: 8453 }, expiresInHours: 1 })) as { ok: boolean; request: { hash: Hex } };
    expect(p2.ok).toBe(true);
    const c = (await tools.agentProposalCancel({ chainId: 8453, agentWallet: wallet, hash: p2.request.hash })) as { ok: boolean; gasUsed: bigint };
    expect(c.ok).toBe(true);
    log('cancelProposal gas', c.gasUsed);
    expect(await blind.agentProposalStatus({ chainId: 8453, wallet, hash: p2.request.hash })).toMatchObject({ status: 'cancelled' });
    // Within the caps there is nothing to ask.
    expect(await tools.agentPropose({ chainId: 8453, agentWallet: wallet, transaction: { to: wallet, data: encodeAgentExecute([{ target: DEV, value: parseEther('0.001'), data: '0x' }]) } })).toMatchObject({ ok: false, refused: 'within the caps' });
  }, 240_000);
});
