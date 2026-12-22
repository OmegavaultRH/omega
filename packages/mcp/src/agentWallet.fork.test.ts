/**
 * The MCP agent signer end to end against REAL Robinhood Chain state on a local anvil fork:
 *
 *   (cd contracts && forge build) && OMEGA_FORK=1 pnpm vitest run packages/mcp/src/agentWallet.fork.test.ts
 *
 * Starts its own anvil (port OMEGA_FORK_PORT, default 8746) forked from the public 4663 RPC (read-only upstream) and
 * stops only that process. The agent wallet factory is deployed on the fork from the compiled artifact; the owner is
 * anvil's public dev account 0 (unlocked on the fork; never a real key). The agent key is made by the MCP signer in a
 * temporary keystore. The swap goes through the LIVE Omega swap router and the real $OMEGA pool. Nothing reaches the
 * real network.
 *
 * The route is quoted read-only against the upstream RPC (the quote scans many venues; a public-RPC fork stops mining
 * after such a scan), then wrapped, checked, signed and sent by the MCP agent signer against the fork.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPublicClient, createWalletClient, erc20Abi, http, type Address, type Hex } from 'viem';
import { createTools } from './tools.ts';
import { forkBlockArgs } from '../../../tests/fork/forkBlock.ts';

const FORK = process.env.OMEGA_FORK === '1';
const PORT = Number(process.env.OMEGA_FORK_PORT ?? 8746);
const RPC = `http://127.0.0.1:${PORT}`;
const UPSTREAM = process.env.OMEGA_FORK_RPC ?? 'https://rpc.mainnet.chain.robinhood.com';
const DEV = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as const;
const OMEGA = '0xb08eFB3599B2fab3Df19CeF1009524fd168A8fa4' as const;
const log = (...a: unknown[]) => console.log('[fork]', ...a);

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = (await r.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

describe.skipIf(!FORK)('MCP agent signer: capped ETH -> $OMEGA swap through an agent wallet on an anvil fork of 4663', () => {
  let anvil: ChildProcess | undefined;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'omega-agent-fork-'));
  const client = createPublicClient({ transport: http(RPC, { timeout: 60_000 }) });
  const owner = createWalletClient({ account: DEV, transport: http(RPC) });
  const env: Record<string, string> = { OMEGA_AGENT_SIGNER: '1', OMEGA_AGENT_PASSPHRASE: 'fork test passphrase', OMEGA_AGENT_KEYSTORE_DIR: path.join(dir, 'keystore') };

  const ownerSend = async (tx: { to: string; data: string; value: string }) => {
    const hash = await owner.sendTransaction({ account: DEV, chain: null, to: tx.to as Address, data: tx.data as Hex, value: BigInt(tx.value) });
    const r = await client.waitForTransactionReceipt({ hash });
    expect(r.status).toBe('success');
    return r;
  };

  beforeAll(async () => {
    if (process.env.OMEGA_FORK_EXISTING !== '1') anvil = spawn(`${process.env.HOME}/.foundry/bin/anvil`, ['--fork-url', UPSTREAM, ...forkBlockArgs(4663, UPSTREAM), '--port', String(PORT), '--host', '127.0.0.1', '--no-rate-limit', '--silent'], { stdio: 'ignore' });
    for (let i = 0; i < 120; i++) {
      try {
        if ((await rpc('eth_chainId')) === '0x1237') break;
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    const art = JSON.parse(readFileSync(new URL('../../../contracts/out/OmegaAgentWalletFactory.sol/OmegaAgentWalletFactory.json', import.meta.url), 'utf8')) as { bytecode: { object: Hex } };
    const hash = await owner.sendTransaction({ account: DEV, chain: null, data: art.bytecode.object });
    const r = await client.waitForTransactionReceipt({ hash });
    env.OMEGA_AGENT_WALLET_FACTORY_4663 = r.contractAddress!;
    log('anvil pid', anvil?.pid ?? 'existing', 'factory', r.contractAddress, 'gas', r.gasUsed);
  }, 120_000);

  afterAll(() => {
    if (anvil?.pid) process.kill(anvil.pid, 'SIGTERM');
    rmSync(dir, { recursive: true, force: true });
  });

  it('agent key -> owner creates the wallet with caps -> agent swaps within the cap -> refused over it', async () => {
    const tools = createTools({ rpcUrl: RPC, env, kdf: { n: 1024, r: 8, p: 1 } });
    const quoting = createTools({ rpcUrl: UPSTREAM });
    // A swap built for the wallet (it pays and receives), then wrapped for the agent key by the tools on the fork.
    const swapFor = async (wallet: Address, agent: Address, amount: string) => tools.agentWrap(4663, agent, wallet, await quoting.swapBuild({ account: wallet, tokenIn: 'ETH', tokenOut: 'OMEGA', amount }));
    const key = tools.agentKeyCreate() as { address: Address };
    log('agent key', key.address);

    const built = (await tools.agentWalletBuild({ action: 'create', owner: DEV, caps: [{ asset: 'ETH', perTx: '0.002', perPeriod: '0.005', periodHours: 24 }, { asset: 'OMEGA', perTx: '1000000000', perPeriod: '1000000000', periodHours: 24 }], fundEth: '0.02', salt: 'fork' })) as { ok: boolean; wallet: Address; agent: Address; transactions: { to: string; data: string; value: string }[] };
    expect(built.ok).toBe(true);
    expect(built.agent).toBe(key.address);
    for (const t of built.transactions) await ownerSend(t);
    const wallet = built.wallet;
    expect(await client.getBalance({ address: wallet })).toBe(2n * 10n ** 16n);
    await rpc('anvil_setBalance', [key.address, '0x2386f26fc10000']); // 0.01 ETH for gas

    const read = (await tools.agentWalletRead({ wallet })) as { createdByOmegaFactory: boolean; agents: { agent: string }[] };
    expect(read.createdByOmegaFactory).toBe(true);
    expect(read.agents[0]!.agent).toBe(key.address);

    // within the cap
    const swap = (await swapFor(wallet, key.address, '0.001')) as { ok: boolean; transactions: { to: string; data: string; value: string; chainId: number }[]; simulation: { gasEstimate: string }; reason?: string };
    expect(swap.ok, swap.reason).toBe(true);
    expect(swap.transactions).toHaveLength(1);
    const sent = (await tools.agentExecute({ agentWallet: wallet, transaction: swap.transactions[0]! })) as { ok: boolean; gasUsed: string; hash: string };
    log('swap through the agent wallet', sent.hash, 'gas', sent.gasUsed);
    expect(sent.ok).toBe(true);
    expect(BigInt(sent.gasUsed)).toBeLessThan(2n ** 24n);
    const omega = await client.readContract({ address: OMEGA, abi: erc20Abi, functionName: 'balanceOf', args: [wallet] });
    log('OMEGA received', omega);
    expect(omega).toBeGreaterThan(0n);

    // over the per-transaction cap: refused before signing, nothing sent
    const nonce = await client.getTransactionCount({ address: key.address });
    const big = (await swapFor(wallet, key.address, '0.003')) as { ok: boolean; refused: string; reason: string };
    expect(big).toMatchObject({ ok: false, refused: 'over the cap' });
    log('refused:', big.reason);
    expect(await client.getTransactionCount({ address: key.address })).toBe(nonce);

    // the owner's view of what is left
    const after = (await tools.agentWalletRead({ wallet })) as { caps: { asset: string; remainingNow: { inThisWindow: string } }[] };
    expect(after.caps[0]!.remainingNow.inThisWindow).toBe('0.004 ETH');
  }, 180_000);
});
