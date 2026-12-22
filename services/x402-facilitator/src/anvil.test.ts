/**
 * End to end on a local anvil (skipped when anvil is not installed): the real JSON-RPC chain code (viem), a test
 * EIP-3009 token placed at the real token address (USDG on a 4663 anvil, USDC on an 8453 anvil), the HTTP server, an
 * EOA payer, an ERC-1271 contract wallet payer, and a direct transfer. Anvil test keys only.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createPublicClient, createTestClient, createWalletClient, encodeAbiParameters, encodeFunctionData, getAddress, hashTypedData, http, parseAbi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { createFacilitator } from './facilitator.ts';
import { startFacilitatorServer } from './server.ts';
import { NETWORKS, TRANSFER_WITH_AUTHORIZATION_TYPES, type ChainId } from './chains.ts';
import { MOCK3009_RUNTIME, MOCK_AGENT_WALLET_CREATION } from './mock3009.bytecode.ts';
import { ANVIL_KEYS, PAYER, SELLER } from './testkit.ts';

const ANVIL = [join(homedir(), '.foundry/bin/anvil'), 'anvil'].find((p) => (p.includes('/') ? existsSync(p) : spawnSync(p, ['--version']).status === 0));
const SETUP = privateKeyToAccount(ANVIL_KEYS.other);
const ABI = parseAbi([
  'function init(string name, string version, bool silent)',
  'function mint(address to, uint256 v)',
  'function transfer(address to, uint256 v) returns (bool)',
  'function balanceOf(address) view returns (uint256)',
  'function register(bytes32 digest)',
]);

const procs: ChildProcess[] = [];
afterAll(() => {
  for (const p of procs) p.kill();
});

async function startAnvil(chainId: ChainId): Promise<string> {
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const p = spawn(ANVIL!, ['--chain-id', String(chainId), '--port', String(port), '--silent'], { stdio: 'ignore' });
  procs.push(p);
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' });
      if (r.ok) return url;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('anvil did not start');
}

const post = (url: string, path: string, body: unknown) => fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());

describe.skipIf(!ANVIL)('anvil end to end', () => {
  for (const chainId of [4663, 8453] as const) {
    it(`settles EOA and ERC-1271 authorizations and a direct transfer on a ${chainId} anvil`, async () => {
      const rpc = await startAnvil(chainId);
      const net = NETWORKS[chainId];
      const token = net.token.address;
      const pub = createPublicClient({ transport: http(rpc) });
      const test = createTestClient({ mode: 'anvil', transport: http(rpc) });
      const setup = createWalletClient({ account: SETUP, transport: http(rpc) });
      const payer = createWalletClient({ account: PAYER, transport: http(rpc) });
      const send = async (w: typeof setup, to: Address, data: Hex) => {
        const h = await w.sendTransaction({ to, data, chain: null });
        expect((await pub.waitForTransactionReceipt({ hash: h })).status).toBe('success');
        return h;
      };
      await test.setCode({ address: token, bytecode: MOCK3009_RUNTIME });
      await send(setup, token, encodeFunctionData({ abi: ABI, functionName: 'init', args: [net.token.name, net.token.version, chainId === 4663] }));
      await send(setup, token, encodeFunctionData({ abi: ABI, functionName: 'mint', args: [PAYER.address, 1_000_000n] }));
      const deploy = await setup.sendTransaction({ data: (MOCK_AGENT_WALLET_CREATION + encodeAbiParameters([{ type: 'address' }], [PAYER.address]).slice(2)) as Hex, chain: null });
      const wallet = getAddress((await pub.waitForTransactionReceipt({ hash: deploy })).contractAddress!);
      await send(setup, token, encodeFunctionData({ abi: ABI, functionName: 'mint', args: [wallet, 1_000_000n] }));
      const balance = (a: Address) => pub.readContract({ address: token, abi: ABI, functionName: 'balanceOf', args: [a] });

      const f = createFacilitator({ chains: { [chainId]: { rpcUrl: rpc } }, settlementKey: ANVIL_KEYS.settlement, settleTimeoutMs: 20_000 });
      const srv = await startFacilitatorServer({ facilitator: f, log: () => {} });
      try {
        const supported = await (await fetch(srv.url + '/supported')).json();
        expect(supported.signers['eip155:*']).toEqual([privateKeyToAccount(ANVIL_KEYS.settlement).address]);

        const rq = { scheme: 'exact', network: net.caip2, amount: '10000', asset: token, payTo: SELLER, maxTimeoutSeconds: 60, extra: { name: net.token.name, version: net.token.version } };
        const block = await pub.getBlock();
        const nowS = block.timestamp > BigInt(Math.floor(Date.now() / 1000)) ? block.timestamp : BigInt(Math.floor(Date.now() / 1000));
        const domain = { name: net.token.name, version: net.token.version, chainId, verifyingContract: token } as const;

        // 1. EOA payer.
        const auth = { from: PAYER.address, to: SELLER, value: 10_000n, validAfter: nowS - 120n, validBefore: nowS + 300n, nonce: ('0x' + '01'.repeat(32)) as Hex };
        const sig = await PAYER.signTypedData({ domain, types: TRANSFER_WITH_AUTHORIZATION_TYPES, primaryType: 'TransferWithAuthorization', message: auth });
        const strAuth = (a: typeof auth) => ({ ...a, value: a.value.toString(), validAfter: a.validAfter.toString(), validBefore: a.validBefore.toString() });
        const body = { x402Version: 2, paymentPayload: { x402Version: 2, accepted: rq, payload: { signature: sig, authorization: strAuth(auth) } }, paymentRequirements: rq };
        expect(await post(srv.url, '/verify', body)).toEqual({ isValid: true, payer: PAYER.address });
        const s1 = await post(srv.url, '/settle', body);
        expect(s1).toMatchObject({ success: true, payer: PAYER.address, network: net.caip2, amount: '10000' });
        expect(await balance(SELLER)).toBe(10_000n);
        expect((await post(srv.url, '/verify', body)).invalidReason).toBe('invalid_transaction_state');
        expect((await post(srv.url, '/settle', body)).success).toBe(false);
        expect(await balance(SELLER)).toBe(10_000n);

        // 2. Contract wallet payer (ERC-1271): registered digest, signed by the agent key.
        const wAuth = { ...auth, from: wallet, nonce: ('0x' + '02'.repeat(32)) as Hex };
        const digest = hashTypedData({ domain, types: TRANSFER_WITH_AUTHORIZATION_TYPES, primaryType: 'TransferWithAuthorization', message: wAuth });
        const wSig = await PAYER.sign({ hash: digest });
        const wBody = { ...body, paymentPayload: { ...body.paymentPayload, payload: { signature: wSig, authorization: strAuth(wAuth) } } };
        expect((await post(srv.url, '/verify', wBody)).invalidReason).toBe('invalid_exact_evm_payload_signature'); // not registered yet
        await send(setup, wallet, encodeFunctionData({ abi: ABI, functionName: 'register', args: [digest] }));
        expect(await post(srv.url, '/verify', wBody)).toEqual({ isValid: true, payer: wallet });
        expect(await post(srv.url, '/settle', wBody)).toMatchObject({ success: true, payer: wallet });
        expect(await balance(SELLER)).toBe(20_000n);

        // 3. Direct transfer: verify-only facilitators settle it too.
        const tx = await send(payer, token, encodeFunctionData({ abi: ABI, functionName: 'transfer', args: [SELLER, 10_000n] }));
        const drq = { ...rq, extra: { ...rq.extra, assetTransferMethod: 'direct-transfer' } };
        const dBody = { x402Version: 2, paymentPayload: { x402Version: 2, accepted: drq, payload: { transaction: tx, from: PAYER.address, to: SELLER, value: '10000', asset: token } }, paymentRequirements: drq };
        const vo = createFacilitator({ chains: { [chainId]: { rpcUrl: rpc } }, verifyOnly: true });
        expect(await vo.settle(dBody)).toMatchObject({ success: true, transaction: tx, payer: PAYER.address });
        expect((await vo.settle(dBody)).success).toBe(false);
        expect(await vo.settle(body)).toMatchObject({ success: false, errorReason: 'unexpected_settle_error' });
      } finally {
        await srv.close();
      }
    }, 60_000);
  }
});
