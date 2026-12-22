/**
 * x402 end to end on local anvil forks: a REAL paywalled API (@omega/x402-seller), the Omega facilitator
 * (services/x402-facilitator) and an Omega agent wallet v2 paying through the MCP tool omega_pay_request.
 *
 *   OMEGA_FORK=1 npx vitest run packages/mcp/src/x402.fork.test.ts                      (Base fork from https://mainnet.base.org)
 *   OMEGA_FORK=1 OMEGA_FORK_UPSTREAM=<4663 archive RPC> ...     (adds the Robinhood Chain fork; the URL is never printed)
 *
 * Needs the Foundry artifacts (cd contracts && forge build) and anvil (~/.foundry/bin). Per chain: starts its own anvil
 * (stopped afterwards; only that process), deploys OmegaAgentWalletFactoryV2 from the compiled artifact with anvil's
 * public dev account 0 (a synthetic deployer, never a real key), creates a v2 wallet through omega_agent_wallet_build
 * with an agent key made by the MCP signer in a temporary keystore, funds it with the chain's live stablecoin (USDC on
 * Base, USDG on 4663), and starts the facilitator (settlement key: anvil's public dev account 1) and a seller on
 * 127.0.0.1. The MCP's fetch is pointed at the local seller (its real fetch only allows public https hosts).
 *
 * Checked: the signed (EIP-3009 through ERC-1271) payment is verified and settled by the facilitator with the token's
 * own transferWithAuthorization and the paid body comes back; the same signed payload sent again is refused; the
 * direct-transfer method is verified by hash and its proof cannot be used twice; a price above the wallet's per-payment
 * cap is refused before anything is signed. Gas of each on-chain step is printed.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWalletClient, decodeEventLog, encodeAbiParameters, erc20Abi, getAddress, http as viemHttp, keccak256, parseAbiItem, type Address, type Hex } from 'viem';
import { createReadClient } from '@omega/chain';
import { createAgentTools } from './agentTools.ts';
import { createStrategyTools } from './strategyTools.ts';
import type { HttpFetch } from './x402.ts';
import { createFacilitator, startFacilitatorServer } from '../../../services/x402-facilitator/src/index.ts';
import { directTransfer, paywallNode, usdcOnBase, usdgOnRobinhood } from '../../x402-seller/src/index.ts';
import { forkBlockArgs } from '../../../tests/fork/forkBlock.ts';

const FORK = process.env.OMEGA_FORK === '1';
const ROOT = path.resolve(import.meta.dirname, '../../..');
const ARTIFACT = path.join(ROOT, 'contracts/out/OmegaAgentWalletFactoryV2.sol/OmegaAgentWalletFactoryV2.json');
const ANVIL = `${process.env.HOME}/.foundry/bin/anvil`;
const DEV = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as const; // anvil dev account 0 (public test key, unlocked)
const SETTLER_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const; // anvil dev account 1 (public)
const PAYEE = getAddress('0x00000000000000000000000000000000000Fee03');
const PUBLIC_ORIGIN = 'https://paid.example.org';
const TRANSFER = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
type Rpc = (method: string, params?: unknown[]) => Promise<unknown>;

interface Net {
  chainId: 8453 | 4663;
  name: string;
  port: number;
  upstream: string | undefined;
  stable: Address;
  /** Puts `amount` of the stablecoin into `to` on the fork. */
  fund: (rpc: Rpc, to: Address, amount: bigint) => Promise<void>;
}

const NETS: Net[] = [
  {
    chainId: 8453,
    name: 'Base',
    port: Number(process.env.OMEGA_X402_FORK_BASE_PORT ?? 18761),
    upstream: process.env.OMEGA_FORK_BASE_RPC ?? 'https://mainnet.base.org',
    stable: getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'),
    // FiatToken v2.2 keeps balances in `balanceAndBlacklistStates` (slot 9); the top bit is the blacklist flag.
    fund: async (rpc, to, amount) => {
      const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [to, 9n]));
      await rpc('anvil_setStorageAt', ['0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', slot, `0x${amount.toString(16).padStart(64, '0')}`]);
    },
  },
  {
    chainId: 4663,
    name: 'Robinhood Chain',
    port: Number(process.env.OMEGA_X402_FORK_RH_PORT ?? 18762),
    upstream: process.env.OMEGA_FORK_UPSTREAM,
    stable: getAddress('0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168'),
    // USDG keeps balances in namespaced storage: move them from a large holder (the Uniswap v4 PoolManager on 4663).
    fund: async (rpc, to, amount) => {
      const holder = '0x8366a39CC670B4001A1121B8F6A443A643e40951';
      await rpc('anvil_impersonateAccount', [holder]);
      await rpc('anvil_setBalance', [holder, '0x8ac7230489e80000']);
      const data = `0xa9059cbb${to.slice(2).toLowerCase().padStart(64, '0')}${amount.toString(16).padStart(64, '0')}`;
      const hash = (await rpc('eth_sendTransaction', [{ from: holder, to: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', data }])) as Hex;
      for (let k = 0; k < 100; k++) {
        const r = (await rpc('eth_getTransactionReceipt', [hash])) as { status: string } | null;
        if (r) {
          if (r.status !== '0x1') throw new Error('USDG funding transfer reverted');
          break;
        }
        await new Promise((s) => setTimeout(s, 100));
      }
      await rpc('anvil_stopImpersonatingAccount', [holder]);
    },
  },
];

for (const net of NETS) {
  describe.skipIf(!FORK || !net.upstream)(`x402 end to end on a ${net.name} fork: agent wallet v2 -> seller -> Omega facilitator`, () => {
    const RPC = `http://127.0.0.1:${net.port}`;
    let anvil: ChildProcess | undefined;
    let seller: http.Server | undefined;
    let fac: { url: string; close: () => Promise<void> } | undefined;
    const dir = mkdtempSync(path.join(os.tmpdir(), `omega-x402-fork-${net.chainId}-`));
    const log = (...a: unknown[]) => console.log(`[x402 ${net.name}]`, ...a);
    const rpc: Rpc = async (method, params = []) => {
      const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      const j = (await r.json()) as { result?: unknown; error?: { message: string } };
      if (j.error) throw new Error(j.error.message);
      return j.result;
    };
    const fork = createReadClient(net.chainId, { rpcUrl: RPC, timeoutMs: 60_000 });
    const owner = createWalletClient({ account: DEV, transport: viemHttp(RPC) });
    const env: Record<string, string> = { OMEGA_AGENT_SIGNER: '1', OMEGA_AGENT_PASSPHRASE: 'x402 fork test passphrase', OMEGA_AGENT_KEYSTORE_DIR: path.join(dir, 'keystore'), OMEGA_AGENT_STRATEGY_FILE: path.join(dir, 'strategies.json') };
    let wallet: Address;
    let agent: Address;
    let factory: Address;
    let sellerUrl = '';
    let served = 0;
    const gas: Record<string, bigint> = {};

    const mine = async (hash: Hex) => {
      const r = await fork.client.waitForTransactionReceipt({ hash });
      expect(r.status).toBe('success');
      return r;
    };
    const balance = (a: Address) => fork.client.readContract({ address: net.stable, abi: erc20Abi, functionName: 'balanceOf', args: [a] });

    beforeAll(async () => {
      expect(existsSync(ARTIFACT), 'run `cd contracts && forge build` first').toBe(true);
      // the upstream URL goes to anvil only (it may carry a key): never printed
      anvil = spawn(ANVIL, ['--fork-url', net.upstream!, ...forkBlockArgs(net.chainId, net.upstream!), '--port', String(net.port), '--host', '127.0.0.1', '--no-rate-limit', '--silent'], { stdio: 'ignore' });
      for (let i = 0; i < 120; i++) {
        try {
          if (Number(await rpc('eth_chainId')) === net.chainId) break;
        } catch {
          /* not up yet */
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      expect(Number(await rpc('eth_chainId'))).toBe(net.chainId);

      // the v2 factory, deployed by the test (it is not on chain yet)
      const bytecode = (JSON.parse(readFileSync(ARTIFACT, 'utf8')) as { bytecode: { object: Hex } }).bytecode.object;
      const dep = await mine(await owner.deployContract({ account: DEV, chain: null, abi: [], bytecode }));
      factory = getAddress(dep.contractAddress!);
      gas.deployFactory = dep.gasUsed;
      env[`OMEGA_AGENT_WALLET_FACTORY_V2_${net.chainId}`] = factory;

      // agent key (MCP signer) and a v2 wallet built by omega_agent_wallet_build, sent by the owner
      const agentTools = createAgentTools({ clientFor: () => fork.client, env, kdf: { n: 1024, r: 8, p: 1 } });
      agent = (agentTools.agentKeyCreate() as { address: Address }).address;
      const built = (await agentTools.agentWalletBuild({ action: 'create', chainId: net.chainId, owner: DEV, caps: [{ asset: 'ETH', perTx: '0.002', perPeriod: '0.01', periodHours: 24 }, { asset: net.stable, perTx: '1', perPeriod: '5', periodHours: 24 }], recipients: [DEV, PAYEE], fundEth: '0.002', salt: `x402-fork-${net.chainId}` })) as { ok: boolean; wallet: Address; version: number; transactions: { to: string; data: string; value: string }[] };
      expect(built.ok, JSON.stringify(built)).toBe(true);
      expect(built.version).toBe(2);
      for (const t of built.transactions) {
        const r = await mine(await owner.sendTransaction({ account: DEV, chain: null, to: t.to as Address, data: t.data as Hex, value: BigInt(t.value) }));
        if (t.to.toLowerCase() === factory.toLowerCase()) gas.createWallet = r.gasUsed;
      }
      wallet = built.wallet;
      await net.fund(rpc, wallet, 10_000_000n);
      expect(await balance(wallet)).toBe(10_000_000n);
      await rpc('anvil_setBalance', [agent, '0x2386f26fc10000']); // 0.01 ETH for the agent's gas
      log('v2 wallet', wallet, 'factory', factory, 'agent', agent);

      // the Omega facilitator (settlement key: anvil's public dev account 1) and a seller in front of it
      const facilitator = createFacilitator({ chains: { [net.chainId]: { rpcUrl: RPC } }, settlementKey: SETTLER_KEY, consumedStorePath: path.join(dir, 'consumed.jsonl') });
      fac = await startFacilitatorServer({ facilitator, port: 0, host: '127.0.0.1', log: () => {} });
      const priced = (price: string) => (net.chainId === 8453 ? usdcOnBase({ payTo: PAYEE, price }) : usdgOnRobinhood({ payTo: PAYEE, price }));
      const routes: Record<string, ReturnType<typeof paywallNode>> = {
        '/quote': paywallNode({ accepts: [priced('0.01')], facilitatorUrl: fac.url, publicOrigin: PUBLIC_ORIGIN }, () => ({ body: { quote: 42, n: ++served } })),
        '/direct': paywallNode({ accepts: [directTransfer(priced('0.02'))], facilitatorUrl: fac.url, publicOrigin: PUBLIC_ORIGIN }, () => ({ body: { direct: true, n: ++served } })),
        '/pricey': paywallNode({ accepts: [priced('2')], facilitatorUrl: fac.url, publicOrigin: PUBLIC_ORIGIN }, () => ({ body: { never: true } })),
      };
      seller = http.createServer((req, res) => {
        const h = routes[(req.url ?? '/').split('?')[0]!];
        if (!h) return void res.writeHead(404).end();
        void h(req, res);
      });
      await new Promise<void>((r) => seller!.listen(0, '127.0.0.1', () => r()));
      sellerUrl = `http://127.0.0.1:${(seller.address() as AddressInfo).port}`;
    }, 300_000);

    afterAll(async () => {
      seller?.close();
      await fac?.close();
      if (anvil?.pid) process.kill(anvil.pid, 'SIGTERM');
      rmSync(dir, { recursive: true, force: true });
      log('gas', Object.fromEntries(Object.entries(gas).map(([k, v]) => [k, v.toString()])));
    });

    /** The MCP's fetch, pointed at the local seller (the public origin stays in the URL the tool checks). */
    const seen: Record<string, string>[] = [];
    const localFetch: HttpFetch = async (r, limits) => {
      const u = new URL(r.url);
      expect(u.origin).toBe(PUBLIC_ORIGIN);
      seen.push(r.headers);
      const res = await fetch(sellerUrl + u.pathname + u.search, { method: r.method, headers: r.headers, ...(r.body !== undefined ? { body: r.body } : {}), signal: AbortSignal.timeout(limits.timeoutMs + 120_000) });
      const body = Buffer.from(await res.arrayBuffer());
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
      return { status: res.status, headers, body: body.subarray(0, limits.maxBytes), truncated: body.length > limits.maxBytes };
    };
    const tools = () => createStrategyTools({ env, readClientFor: () => fork, fetch: localFetch, receiptTimeoutMs: 60_000 });
    const transfers = async (hash: Hex) => {
      const r = await mine(hash);
      return { r, logs: r.logs.filter((l) => l.address.toLowerCase() === net.stable.toLowerCase() && l.topics[0] === TRANSFER_TOPIC).map((l) => decodeEventLog({ abi: [TRANSFER], data: l.data, topics: l.topics }).args) };
    };
    const paymentHeader = (h: Record<string, string>) => {
      const name = Object.keys(h).find((k) => /^(payment-signature|x-payment)$/i.test(k))!;
      return { [name]: h[name]! };
    };

    it('signed payment (EIP-3009 via ERC-1271): registered, verified, settled by the facilitator; the body comes back', async () => {
      const before = await balance(PAYEE);
      const out = (await tools().payRequest({ url: `${PUBLIC_ORIGIN}/quote`, agentWallet: wallet, maxAmount: '0.05' })) as { ok: boolean; status: number; body: string; paid: { method: string; registration: Hex; chainId: number }; settlement: { success: boolean; transaction: Hex; payer: string } };
      expect(out.ok, JSON.stringify(out)).toBe(true);
      expect(out.status).toBe(200);
      expect(JSON.parse(out.body)).toMatchObject({ quote: 42 });
      expect(out.paid).toMatchObject({ method: 'eip3009', chainId: net.chainId });
      expect(out.settlement).toMatchObject({ success: true });
      expect(out.settlement.payer.toLowerCase()).toBe(wallet.toLowerCase());
      const reg = await mine(out.paid.registration);
      gas.authorizePayment = reg.gasUsed;
      const s = await transfers(out.settlement.transaction);
      gas.settleTransferWithAuthorization = s.r.gasUsed;
      expect(s.logs).toEqual([{ from: wallet, to: PAYEE, value: 10_000n }]);
      expect(await balance(PAYEE)).toBe(before + 10_000n);
      log('signed payment: registration gas', reg.gasUsed, 'settlement gas', s.r.gasUsed);

      // the same signed payload again: the facilitator refuses it (the token's nonce is used), nothing more is served
      const n = served;
      const again = await fetch(`${sellerUrl}/quote`, { headers: paymentHeader(seen.at(-1)!) });
      expect(again.status).toBe(402);
      expect(served).toBe(n);
      expect(await balance(PAYEE)).toBe(before + 10_000n);
    }, 300_000);

    it('direct transfer (fallback): verified by hash, the proof cannot be used twice', async () => {
      const out = (await tools().payRequest({ url: `${PUBLIC_ORIGIN}/direct`, agentWallet: wallet, maxAmount: '0.05' })) as { ok: boolean; body: string; paid: { method: string; transaction: Hex } };
      expect(out.ok, JSON.stringify(out)).toBe(true);
      expect(JSON.parse(out.body)).toMatchObject({ direct: true });
      expect(out.paid.method).toBe('direct-transfer');
      const t = await transfers(out.paid.transaction);
      gas.directTransferExecute = t.r.gasUsed;
      expect(t.logs).toEqual([{ from: wallet, to: PAYEE, value: 20_000n }]);
      const n = served;
      expect((await fetch(`${sellerUrl}/direct`, { headers: paymentHeader(seen.at(-1)!) })).status).toBe(402);
      expect(served).toBe(n);
      log('direct transfer gas', t.r.gasUsed);
    }, 300_000);

    it('a price above the per-payment cap is refused before anything is signed', async () => {
      const nonce = await fork.client.getTransactionCount({ address: agent });
      const out = (await tools().payRequest({ url: `${PUBLIC_ORIGIN}/pricey`, agentWallet: wallet, maxAmount: '5' })) as { ok: boolean; refused: string };
      expect(out).toMatchObject({ ok: false, refused: 'over the cap' });
      expect(await fork.client.getTransactionCount({ address: agent })).toBe(nonce);
    }, 120_000);
  });
}
