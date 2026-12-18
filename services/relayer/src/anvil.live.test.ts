/**
 * Live mode end to end against a real local anvil started with --chain-id 4663 (the same setup as the fork E2E),
 * using anvil's PUBLIC dev keys only. Skipped when ~/.foundry/bin/anvil is missing.
 * Covers: start-up refusals (signer ≠ processor, RPC chain ≠ RELAYER_CHAIN_ID, key in anvil mode), local signing +
 * raw send + receipts, public job, ASP postman (Deposited → policy → Poseidon root → setAspRoot on chain → /v1/asp),
 * health balances. The pool is a test double (test-vectors/MockAspPool.sol): no proof check, no funds.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createPublicClient, createWalletClient, getAddress, http, parseAbi, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { boot, StartRefused, type Booted } from './boot.ts';
import { computeContext } from './context.ts';
import { aspRoot } from './asptree.ts';
import { createLogger } from './log.ts';

const ANVIL = join(homedir(), '.foundry/bin/anvil');
// anvil's well-known public dev keys (never use for anything real)
const DEV0 = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as Hex;
const DEV1 = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as Hex;
const DEV2 = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a' as Hex;
const SIGNER = privateKeyToAccount(DEV1).address;
const MOCK_ABI = parseAbi([
  'constructor(address postman)',
  'function deposit(uint256 label)',
  'function aspRoot() view returns (uint256)',
  'function spentNullifiers(uint256) view returns (bool)',
]);

let anvil: ChildProcess | undefined;
let rpcUrl = '';
let pool: `0x${string}` = '0x';
const lines: string[] = [];
const log = createLogger((l) => lines.push(l), 'live');

async function waitRpc(url: string) {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }) });
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('anvil did not start');
}

const baseEnv = (): Record<string, string | undefined> => ({
  RELAYER_MODE: 'live',
  RELAYER_CHAIN_ID: '4663',
  RELAYER_RPC_URL: rpcUrl,
  RELAYER_SIGNER_KEY: DEV1,
  RELAYER_PROCESSOR: SIGNER,
  RELAYER_FEE_RECIPIENT: SIGNER,
  RELAYER_POOL_ALLOWLIST: pool,
  RELAYER_PUBLIC_JOBS: 'true',
  // Public live mode needs a fee > 0 per relayed pool (red team RT3-REL-01).
  RELAYER_MIN_FEES: JSON.stringify({ [pool]: '1' }),
  RELAYER_RECEIPT_TIMEOUT_MS: '10000',
  RELAYER_CLIENT_IP_HEADER: 'x-real-ip', // public live mode needs it (M3)
  RELAYER_POOL_ASSETS: JSON.stringify({ [pool]: 'eth' }), // gas-indexed fee (M2)
  RELAYER_ALLOW_DEV_KEYS: 'true', // dev keys only with a loopback RPC (L4)
});

describe.skipIf(!existsSync(ANVIL))('live mode against anvil --chain-id 4663', () => {
  beforeAll(async () => {
    const port = 20_000 + Math.floor(Math.random() * 30_000);
    rpcUrl = `http://127.0.0.1:${port}`;
    anvil = spawn(ANVIL, ['--chain-id', '4663', '--port', String(port), '--silent'], { stdio: 'ignore' });
    await waitRpc(rpcUrl);
    const deployer = createWalletClient({ account: privateKeyToAccount(DEV0), transport: http(rpcUrl) });
    const pub = createPublicClient({ transport: http(rpcUrl) });
    const bytecode = (JSON.parse(readFileSync(new URL('../test-vectors/mock-asp-pool.json', import.meta.url), 'utf8')) as { bytecode: Hex }).bytecode;
    const chain = { id: 4663, name: 'anvil-4663', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } } as const;
    const h = await deployer.deployContract({ abi: MOCK_ABI, bytecode, args: [SIGNER], chain });
    pool = getAddress((await pub.waitForTransactionReceipt({ hash: h })).contractAddress!);
    const user = createWalletClient({ account: privateKeyToAccount(DEV2), transport: http(rpcUrl) });
    for (const label of [11n, 22n]) await pub.waitForTransactionReceipt({ hash: await user.writeContract({ address: pool, abi: MOCK_ABI, functionName: 'deposit', args: [label], chain }) });
  }, 30_000);

  afterAll(() => {
    anvil?.kill('SIGTERM'); // only the anvil this test started
  });

  it('refuses to start when the key does not match RELAYER_PROCESSOR', async () => {
    const env: Record<string, string | undefined> = { ...baseEnv(), RELAYER_PROCESSOR: '0x00000000000000000000000000000000000c0001' };
    await expect(boot(env, { log })).rejects.toMatchObject({ reason: 'signer_mismatch' });
    expect(env.RELAYER_SIGNER_KEY).toBeUndefined(); // consumed even on refusal
  });

  it('refuses to start when the RPC chain id differs', async () => {
    await expect(boot({ ...baseEnv(), RELAYER_CHAIN_ID: '4664' }, { log })).rejects.toMatchObject({ reason: 'rpc_chain_mismatch' });
  });

  it('refuses a signer key in anvil mode and live mode without a chain id', async () => {
    await expect(boot({ ...baseEnv(), RELAYER_MODE: 'anvil' }, { log })).rejects.toBeInstanceOf(StartRefused);
    await expect(boot({ ...baseEnv(), RELAYER_CHAIN_ID: undefined }, { log })).rejects.toMatchObject({ reason: 'bad_env' });
  });

  it('ASP publishes the Poseidon root on chain, then a public job is signed, sent raw and mined', async () => {
    let b: Booted | undefined;
    try {
      b = await boot(
        { ...baseEnv(), RELAYER_ASP: 'true', RELAYER_ASP_SHARE_SIGNER: 'true', RELAYER_ASP_START_BLOCK: '0', RELAYER_ASP_DELAY_S: '0', RELAYER_ASP_CONFIRMATIONS: '0', RELAYER_ASP_PUBLISH_INTERVAL_S: '0', RELAYER_ASP_POLL_S: '3600' },
        { log },
      );
      expect(b.signer).toBe(SIGNER);
      expect(b.postman).toBe(SIGNER); // RELAYER_ASP_SHARE_SIGNER=true: the postman shares the signer key (one nonce counter)
      await b.asp!.tick();
      const pub = createPublicClient({ transport: http(rpcUrl) });
      const root = await pub.readContract({ address: pool, abi: MOCK_ABI, functionName: 'aspRoot' });
      expect(root).toBe(aspRoot([11n, 22n]));
      await new Promise<void>((r) => b!.server.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${(b.server.address() as AddressInfo).port}`;
      const asp = (await (await fetch(`${base}/v1/asp?pool=${pool}`)).json()) as { root: string; labels: string[]; policy: string };
      expect(asp).toEqual({ pool, root: root.toString(), labels: ['11', '22'], policy: expect.any(String) });

      // The fee must cover gas at the current base fee (M2): 0.01 ETH is far above it on anvil.
      const w = { processor: SIGNER, recipient: getAddress('0x00000000000000000000000000000000000c0005'), feeRecipient: SIGNER, relayFee: 10n ** 16n, data: '0x' as Hex };
      const ctx = computeContext(4663, pool, 12345n, w);
      const job = (nullifier: bigint, asproot: bigint) => ({
        chainId: 4663,
        pool,
        withdrawal: { ...w, relayFee: w.relayFee.toString() },
        proof: Array.from({ length: 24 }, (_, i) => String(i + 1)),
        publicSignals: ['1', nullifier.toString(), (10n ** 18n).toString(), '3', asproot.toString(), ctx.toString()],
      });
      const post = (x: unknown) => fetch(`${base}/v1/jobs`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://app.omegavault.tech' }, body: JSON.stringify(x) });
      const r = await post(job(77n, root));
      expect(r.status).toBe(202);
      expect(r.headers.get('access-control-allow-origin')).toBe('https://app.omegavault.tech');
      const j = (await r.json()) as { receipt: string; txHash: Hex };
      expect(j.receipt).toBe('success');
      const tx = await pub.getTransaction({ hash: j.txHash });
      expect(getAddress(tx.from)).toBe(SIGNER);
      expect(tx.chainId).toBe(4663);
      expect(await pub.readContract({ address: pool, abi: MOCK_ABI, functionName: 'spentNullifiers', args: [77n] })).toBe(true);
      expect(((await (await post(job(77n, root))).json()) as { error: { code: string } }).error.code).toBe('replay');
      expect(((await (await post(job(78n, 5n))).json()) as { error: { code: string } }).error.code).toBe('asp_root_stale');

      const h = (await (await fetch(`${base}/v1/health`)).json()) as { status: string; balances: { role: string; status: string }[]; asp: { pools: { postmanOk: boolean }[] } };
      expect(h.status).toBe('ok');
      expect(h.balances.map((x) => [x.role, x.status])).toEqual([
        ['signer', 'ok'],
        ['postman', 'ok'],
      ]);
      expect(h.asp.pools[0]!.postmanOk).toBe(true);
      expect(lines.join('\n').toLowerCase()).not.toContain(DEV1.slice(2));
    } finally {
      b?.server.closeAllConnections();
      b?.stop();
    }
  }, 60_000);

  it('balance below the minimum: health degraded and jobs refused with relay_balance_low', async () => {
    const b = await boot({ ...baseEnv(), RELAYER_BALANCE_WARN_WEI: (10n ** 30n).toString(), RELAYER_BALANCE_MIN_WEI: (10n ** 29n).toString() }, { log });
    try {
      await new Promise<void>((r) => b.server.listen(0, '127.0.0.1', r));
      const base = `http://127.0.0.1:${(b.server.address() as AddressInfo).port}`;
      const h = (await (await fetch(`${base}/v1/health`)).json()) as { status: string; balances: { status: string }[] };
      expect(h.status).toBe('degraded');
      expect(h.balances[0]!.status).toBe('empty');
      const w = { processor: SIGNER, recipient: SIGNER, feeRecipient: SIGNER, relayFee: '1', data: '0x' };
      const r = await fetch(`${base}/v1/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chainId: 4663, pool, withdrawal: w, proof: Array.from({ length: 24 }, (_, i) => String(i + 1)), publicSignals: ['1', '2', '3', '4', '5', '6'] }) });
      expect(r.status).toBe(503);
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe('relay_balance_low');
      expect(lines.some((l) => l.includes('"event":"balance_alert"') && l.includes('"to":"empty"'))).toBe(true);
    } finally {
      b.server.closeAllConnections();
      b.stop();
    }
  });
});
