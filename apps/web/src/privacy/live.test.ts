import { describe, expect, it } from 'vitest';
import { getAddress, keccak256, type Address, type Hex } from 'viem';
import { mldsaVerify, OMEGA_VAULT_CONTEXT, poseidon2, BN254_SCALAR_FIELD } from '@omega/crypto';
import { computeShieldedContext } from '@omega/sdk';
import { livePrivacyStatic, readLivePool, serviceUrl, shieldedNetwork, KEYS_MISSING_REASON, NOT_DEPLOYED_REASON, type LivePrivacy } from './config.ts';
import { fetchPinned, KeysError, loadProvingKeys, normalizeBase, sha256Hex, circuitFiles, type KeysManifest } from './keys.ts';
import { buildWithdraw, commonLimits, proofRequest, reviewFor, SELF_RELAY_WARNING, withdrawalFor } from './actions.ts';
import { merklePath, merkleRoot, prefixRoots, zeros } from './merkle.ts';
import { authKeyHashOf, authKeyHashOfSeed, pqKey, quantumPrecommitment, quantumRagequitCalldata, quantumWithdrawCalldata, ragequitAuthMessage, signAuth, withdrawAuthMessage, WITHDRAW_AUTH_DOMAIN } from './quantum.ts';
import { checkNote, commitmentOf, newSecrets, noteId, type Note } from './notes.ts';
import { ragequitInput, withdrawInput } from './prover.ts';
import { isQuantumNote, relayable } from './pipeline.ts';
import { privacyServiceOrigins } from '../../csp.config.ts';

// Synthetic addresses only.
const REG = '0x00000000000000000000000000000000000b0001' as Address;
const P_ETH = '0x00000000000000000000000000000000000b0011' as Address;
const P_Q = '0x00000000000000000000000000000000000b0012' as Address;
const SEND = '0x00000000000000000000000000000000000b0021' as Address;
const ME = '0x00000000000000000000000000000000000d0001' as Address;
const TO = '0x00000000000000000000000000000000000d0002' as Address;
const ZERO = '0x0000000000000000000000000000000000000000' as Address;

function live(p: Partial<LivePrivacy> = {}): LivePrivacy {
  return {
    static: { registry: REG, pools: [{ key: 'privacyPoolEth', address: P_ETH, kind: 'classical' }, { key: 'quantumPoolEth', address: P_Q, kind: 'quantum' }], adapters: { send: SEND, swap: null, bridge: null, batch: null }, fromBlock: 100n },
    pools: [
      { address: P_ETH, asset: ZERO, symbol: 'ETH', decimals: 18, minDeposit: 10n ** 15n, vettingFeeBps: 25, label: 'ETH privacy pool', kind: 'classical' },
      { address: P_Q, asset: ZERO, symbol: 'ETH', decimals: 18, minDeposit: 10n ** 15n, vettingFeeBps: 25, label: 'ETH Quantum Privacy Pool', kind: 'quantum' },
    ],
    keys: { base: '/privacy/keys/', manifestSha256: 'a'.repeat(64), manifest: manifest() },
    keysError: null,
    relayerUrl: 'https://relay.omegavault.tech',
    aspUrl: 'https://relay.omegavault.tech',
    ...p,
  };
}

function manifest(o: Partial<KeysManifest> = {}): KeysManifest {
  const f = (id: string, ext: string) => ({ file: `${id}.${'0'.repeat(16)}.${ext}`, sha256: 'b'.repeat(64), bytes: 10 });
  const c = (id: string) => ({ wasm: f(id, 'wasm'), zkey: f(id, 'zkey'), vkey: f(id, 'vkey.json') });
  return { format: 'omega-privacy-keys/v2', chainId: 4663, setup: { kind: 'plonk-universal', ptau: 'powersOfTau28_hez_final_15.ptau', ptauBlake2b: 'd'.repeat(128) }, circuits: { withdraw_main: c('withdraw_main'), withdraw_pq_main: c('withdraw_pq_main'), ragequit_main: c('ragequit_main') }, ...o };
}

const enc = (s: string) => new TextEncoder().encode(s);
function fakeFetch(files: Record<string, Uint8Array>): typeof fetch {
  return (async (u: string) => {
    const b = files[u];
    return b ? new Response(b as Uint8Array<ArrayBuffer>) : new Response('no', { status: 404 });
  }) as unknown as typeof fetch;
}

describe('4663 network config', () => {
  it('the generated deployments hold the privacy add-on (plan 0x2959e5ec…ddf077, 2026-12-17); the testnet stays not deployed', () => {
    const s = livePrivacyStatic(4663)!;
    expect(s.registry).toBe('0x45FEbFAE74530c2AC1bf13e59E1DD10dE5e22622');
    expect(s.pools.map((p) => [p.key, p.address, p.kind])).toEqual([
      ['privacyPoolEth', '0x1F9Fc585dafAD327484F8ce517f98cCDb23215E4', 'classical'],
      ['privacyPoolUsdg', '0xE6a228015Ef3844C2cF3353433768b0Cf24C1e00', 'classical'],
      ['quantumPoolEth', '0x869C2c254A8A17535f39803ebe7D045515189A6b', 'quantum'],
      ['quantumPoolUsdg', '0x660736bdc4AcEB5DB0681280237D42870cF24e7C', 'quantum'],
    ]);
    expect(s.adapters).toEqual({ send: '0x3e62A4619de5B8Db82f1B5482A6F852ec436Ba75', swap: '0x672B81EECe0eC6dE9b9aa3C4fcE315b5Df141d92', bridge: '0x37D727F72d4E989B7Bc7d89fA6eF58da04435BCC', batch: '0xD9bDB45386E246532631F7ABA5fDf36837e029B9' });
    expect(s.fromBlock > 0n && s.fromBlock <= 140605710n).toBe(true);
    expect(livePrivacyStatic(46630)).toBeNull();
    expect(shieldedNetwork(46630).deployed).toBe(false);
    expect(shieldedNetwork(46630).notDeployedReason).toBe(NOT_DEPLOYED_REASON);
  });
  it('deployed only with pools AND proving keys; services from env; prover is local only on the devnet', () => {
    const n = shieldedNetwork(4663, null, live());
    expect(n.deployed).toBe(true);
    expect(n.live).toBe(true);
    expect(n.prover).toBeNull();
    expect(n.keys?.manifestSha256).toBe('a'.repeat(64));
    expect(n.relayer).toEqual({ url: 'https://relay.omegavault.tech', token: null });
    expect(n.registry).toBe(REG);
    expect(n.pools.map((p) => p.kind)).toEqual(['classical', 'quantum']);
    expect(n.fromBlock).toBe(100n);
    const noKeys = shieldedNetwork(4663, null, live({ keys: null, keysError: 'not published' }));
    expect(noKeys.deployed).toBe(false);
    expect(noKeys.notDeployedReason).toContain(KEYS_MISSING_REASON);
    expect(shieldedNetwork(4663, null, live({ pools: [] })).deployed).toBe(false);
    const noRelay = shieldedNetwork(4663, null, live({ relayerUrl: null, aspUrl: null }));
    expect(noRelay.deployed).toBe(true);
    expect(noRelay.relayer).toBeNull();
    expect(noRelay.asp).toBeNull();
  });
  it('service URLs: https, or local http outside production; "off" disables', () => {
    expect(serviceUrl(undefined, 'https://relay.omegavault.tech', true)).toBe('https://relay.omegavault.tech');
    expect(serviceUrl('off', 'https://relay.omegavault.tech', true)).toBeNull();
    expect(serviceUrl('http://127.0.0.1:3502', null, true)).toBeNull();
    expect(serviceUrl('http://127.0.0.1:3502', null, false)).toBe('http://127.0.0.1:3502');
    expect(serviceUrl('http://relay.example', null, false)).toBeNull();
    expect(serviceUrl('https://relay.example/', null, true)).toBe('https://relay.example');
    expect(privacyServiceOrigins('production', {})).toEqual(['https://relay.omegavault.tech', 'https://relay-base.omegavault.tech']);
    expect(privacyServiceOrigins('production', { VITE_PRIVACY_RELAYER_URL: 'off', VITE_PRIVACY_RELAYER_URL_8453: 'off' })).toEqual([]);
    expect(privacyServiceOrigins('production', { VITE_PRIVACY_RELAYER_URL: 'http://127.0.0.1:9', VITE_PRIVACY_RELAYER_URL_8453: 'http://127.0.0.1:9' })).toEqual([]);
    expect(privacyServiceOrigins('devnet', { VITE_PRIVACY_RELAYER_URL: 'http://127.0.0.1:9', VITE_PRIVACY_ASP_URL: 'https://asp.example/x', VITE_PRIVACY_RELAYER_URL_8453: 'off' })).toEqual(['http://127.0.0.1:9', 'https://asp.example']);
    // Base: its own instance; the default host is allowed even before the build sets VITE_PRIVACY_RELAYER_URL_8453.
    expect(privacyServiceOrigins('production', { VITE_PRIVACY_RELAYER_URL_8453: 'https://relay-base.omegavault.tech/' })).toEqual(['https://relay.omegavault.tech', 'https://relay-base.omegavault.tech']);
    expect(privacyServiceOrigins('devnet', { VITE_PRIVACY_RELAYER_URL_8453: 'http://127.0.0.1:7' })).toEqual(['https://relay.omegavault.tech', 'http://127.0.0.1:7']);
  });
  it('reads a pool from the registry record and the pool’s live deposit fee', async () => {
    const calls: string[] = [];
    const rc = {
      client: {
        readContract: async (a: { functionName: string; address: Address }) => {
          calls.push(a.functionName);
          if (a.functionName === 'getPool') return { kind: 1, asset: ZERO, minDeposit: 10n ** 15n, status: 1 };
          if (a.functionName === 'depositFeeBps') return 25n;
          throw new Error('unexpected');
        },
      },
    } as never;
    const p = await readLivePool(rc, REG, { key: 'quantumPoolEth', address: P_Q, kind: 'quantum' });
    expect(p).toMatchObject({ address: P_Q, asset: ZERO, symbol: 'ETH', decimals: 18, minDeposit: 10n ** 15n, vettingFeeBps: 25, kind: 'quantum' });
    await expect(readLivePool(rc, REG, { key: 'privacyPoolEth', address: P_Q, kind: 'classical' })).rejects.toThrow(/quantum pool on chain/);
    expect(calls).toContain('depositFeeBps');
  });
});

describe('proving keys manifest', () => {
  it('needs a pin; refuses a manifest or a file whose sha256 differs; refuses the old Groth16 (v1) manifest', async () => {
    const text = enc(JSON.stringify(manifest()));
    const sha = await sha256Hex(text);
    await expect(loadProvingKeys({ chainId: 4663, pin: '', fetchFn: fakeFetch({}) })).rejects.toMatchObject({ code: 'no_pin' });
    await expect(loadProvingKeys({ chainId: 4663, pin: 'zz', fetchFn: fakeFetch({}) })).rejects.toMatchObject({ code: 'bad_pin' });
    await expect(loadProvingKeys({ chainId: 4663, pin: 'f'.repeat(64), base: '/k/', fetchFn: fakeFetch({ '/k/manifest.json': text }) })).rejects.toMatchObject({ code: 'hash_mismatch' });
    const ok = await loadProvingKeys({ chainId: 4663, pin: sha, base: '/k/', production: true, fetchFn: fakeFetch({ '/k/manifest.json': text }) });
    expect(ok.manifest.setup.kind).toBe('plonk-universal');
    expect(circuitFiles(ok, 'withdraw_pq_main').zkey.url).toBe(`/k/withdraw_pq_main.${'0'.repeat(16)}.zkey`);
    await expect(loadProvingKeys({ chainId: 46630, pin: sha, base: '/k/', fetchFn: fakeFetch({ '/k/manifest.json': text }) })).rejects.toMatchObject({ code: 'wrong_chain' });
    const { setup: _s, ...rest } = manifest();
    const v1 = enc(JSON.stringify({ ...rest, format: 'omega-privacy-keys/v1', ceremony: { title: 'dry', dryRun: true, transcriptSha256: 'c'.repeat(64) } }));
    await expect(loadProvingKeys({ chainId: 4663, pin: await sha256Hex(v1), base: '/k/', fetchFn: fakeFetch({ '/k/manifest.json': v1 }) })).rejects.toMatchObject({ code: 'bad_manifest' });
    const bad = enc(JSON.stringify({ ...manifest(), extra: 1 }));
    await expect(loadProvingKeys({ chainId: 4663, pin: await sha256Hex(bad), base: '/k/', fetchFn: fakeFetch({ '/k/manifest.json': bad }) })).rejects.toMatchObject({ code: 'bad_manifest' });
  });
  it('fetchPinned returns the bytes only when the fingerprint matches', async () => {
    const b = enc('zkey bytes');
    const h = await sha256Hex(b);
    expect(await fetchPinned('/x', h, 100, fakeFetch({ '/x': b }))).toEqual(b);
    await expect(fetchPinned('/x', 'a'.repeat(64), 100, fakeFetch({ '/x': b }))).rejects.toBeInstanceOf(KeysError);
    await expect(fetchPinned('/x', h, 3, fakeFetch({ '/x': b }))).rejects.toMatchObject({ code: 'too_large' });
    await expect(fetchPinned('/y', h, 100, fakeFetch({}))).rejects.toMatchObject({ code: 'unreachable' });
  });
  it('key base must be a same-origin path', () => {
    expect(normalizeBase(undefined)).toBe('/privacy/keys/');
    expect(normalizeBase('/keys')).toBe('/keys/');
    expect(normalizeBase('https://cdn.example/keys/')).toBe('/privacy/keys/');
    expect(normalizeBase('//cdn.example/')).toBe('/privacy/keys/');
    expect(normalizeBase('/a/../b')).toBe('/privacy/keys/');
  });
});

function note(p: Partial<Note> = {}): Note {
  const s = newSecrets();
  const label = 77n;
  const value = 10n ** 17n;
  return { id: noteId(), chainId: 4663, pool: P_ETH, asset: ZERO, value: value.toString(), label: label.toString(), nullifier: s.nullifier.toString(), secret: s.secret.toString(), precommitment: s.precommitment.toString(), commitment: commitmentOf(value, label, s.precommitment).toString(), leafIndex: 0, status: 'unspent', origin: { kind: 'deposit' }, depositor: ME, createdAt: 1, ...p };
}

describe('self-relay and plain withdrawals', () => {
  const net = shieldedNetwork(4663, null, live());
  it('self-relay: processor = the user, relay fee 0, the review says the wallet is the public sender', () => {
    const a = buildWithdraw({ net, note: note(), amount: 2n * 10n ** 16n, recipient: TO.toLowerCase() });
    expect(a).toMatchObject({ kind: 'withdraw', adapter: getAddress(TO), data: '0x', withdrawn: 2n * 10n ** 16n });
    const w = withdrawalFor(a, { processor: ME, feeRecipient: ME, fee: 0n });
    expect(w).toEqual({ processor: getAddress(ME), recipient: getAddress(TO), feeRecipient: getAddress(ME), relayFee: 0n, data: '0x' });
    const r = reviewFor(a, { source: net.pools[0]!, relayFee: 0n, relayer: ME, selfRelay: true, live: true });
    expect(r.limits[0]).toBe(SELF_RELAY_WARNING);
    expect(SELF_RELAY_WARNING).toMatch(/public sender/);
    expect(SELF_RELAY_WARNING).toMatch(/fresh address/);
    expect(r.publicRows.find((x) => x.label === 'Sent by')?.value).toContain('Your wallet');
    expect(r.publicRows.some((x) => x.label === 'Relayer fee')).toBe(false);
    expect(r.limits.join(' ')).not.toMatch(/test network|single-party/);
    // The context binds the processor: a relayer cannot reuse a self-relay proof (and vice versa).
    const relayed = withdrawalFor(a, { processor: TO, feeRecipient: TO, fee: 1n });
    expect(computeShieldedContext(4663, P_ETH, 5n, w)).not.toBe(computeShieldedContext(4663, P_ETH, 5n, relayed));
  });
  it('wording on live networks: no test-network or prototype limits', () => {
    const live1 = commonLimits({ live: true }).join(' ');
    expect(live1).not.toMatch(/test network|single-party|prototype|anonymous|untraceable/i);
    expect(commonLimits({}).join(' ')).toMatch(/Test network/);
  });
  it('refuses bad recipients and amounts', () => {
    expect(() => buildWithdraw({ net, note: note(), amount: 1n, recipient: 'nope' })).toThrow(/address/);
    expect(() => buildWithdraw({ net, note: note(), amount: 1n, recipient: ZERO })).toThrow(/zero/);
    expect(() => buildWithdraw({ net, note: note(), amount: 10n ** 18n, recipient: TO })).toThrow(/larger/);
  });
  it('quantum notes are never relayed; classical ones are when a relayer is configured', () => {
    expect(relayable(net, note())).toBe(true);
    expect(isQuantumNote(net, note({ pool: P_Q }))).toBe(true);
    expect(relayable(net, note({ pool: P_Q }))).toBe(false);
    expect(relayable(shieldedNetwork(4663, null, live({ relayerUrl: null })), note())).toBe(false);
  });
});

describe('merkle trees (pool state tree / ASP tree)', () => {
  it('incremental roots equal the full tree; paths hash up to the root', () => {
    const leaves = [11n, 22n, 33n, 44n, 55n];
    const roots = prefixRoots(leaves);
    leaves.forEach((_, k) => expect(roots[k]).toBe(merkleRoot(leaves.slice(0, k + 1))));
    expect(merkleRoot([])).toBe(zeros()[20]);
    const p = merklePath(leaves, 3);
    let h = leaves[3]!;
    p.elements.forEach((e, i) => (h = p.indices[i] ? poseidon2(e, h) : poseidon2(h, e)));
    expect(h).toBe(p.root);
    expect(() => merklePath(leaves, 5)).toThrow();
  });
  it('withdraw inputs: classical has authKeyHash 0; quantum carries both key hashes; unapproved label refused', () => {
    const n = note();
    const change = newSecrets();
    const leaves = [5n, BigInt(n.commitment!)];
    const req = proofRequest({ note: { ...n, leafIndex: 1 }, leaves, aspLabels: [3n, 77n], withdrawn: 10n ** 16n, context: 9n, change });
    const inp = withdrawInput(req);
    expect(req.circuit).toBe('withdraw_main');
    expect(inp.authKeyHash).toBe('0');
    expect(inp.newAuthKeyHash).toBe('0');
    expect(inp.stateRoot).toBe(merkleRoot(leaves).toString());
    expect(inp.aspRoot).toBe(merkleRoot([3n, 77n]).toString());
    expect((inp.statePathElements as string[]).length).toBe(20);
    expect(inp.skipChange).toBe('0');
    const q = proofRequest({ note: { ...n, leafIndex: 1 }, leaves, aspLabels: [77n], withdrawn: 10n ** 17n, context: 9n, change, pq: { authKeyHash: 123n, newAuthKeyHash: 456n } });
    expect(q.circuit).toBe('withdraw_pq_main');
    expect(withdrawInput(q)).toMatchObject({ authKeyHash: '123', newAuthKeyHash: '456', skipChange: '1' });
    expect(() => proofRequest({ note: { ...n, leafIndex: 1 }, leaves, aspLabels: [3n], withdrawn: 1n, context: 9n, change })).toThrow(/ASP/);
    expect(ragequitInput({ circuit: 'ragequit_main', value: '1', label: '2', nullifier: '3', secret: '4', context: '5' })).toEqual({ value: '1', label: '2', context: '5', nullifier: '3', secret: '4' });
  });
});

describe('quantum privacy pool notes', () => {
  const seed = `0x${'42'.repeat(32)}` as Hex;
  it('authKeyHash = keccak256(publicKey) mod r, deterministic from the seed', () => {
    const k = pqKey(seed);
    expect(authKeyHashOf(k.publicKey)).toBe(BigInt(keccak256(k.publicKey)) % BN254_SCALAR_FIELD);
    expect(authKeyHashOfSeed(seed)).toBe(authKeyHashOf(pqKey(seed).publicKey));
  });
  it('withdraw / ragequit auth messages match the contract encoding and are signed under the vault context', () => {
    const pub = ['1', '2', '3', '4', '5', '6', '7'];
    const m = withdrawAuthMessage(4663, P_Q, 99n, pub);
    expect((m.length - 2) / 2).toBe(32 * 11);
    expect(m.slice(2, 66)).toBe(WITHDRAW_AUTH_DOMAIN.slice(2));
    expect(BigInt(`0x${m.slice(66, 130)}`)).toBe(4663n);
    expect(() => withdrawAuthMessage(4663, P_Q, 99n, pub.slice(1))).toThrow();
    const auth = signAuth(seed, m);
    const bytes = (h: Hex) => Uint8Array.from(h.slice(2).match(/../g)!.map((x) => parseInt(x, 16)));
    expect(mldsaVerify(bytes(auth.publicKey), bytes(m), bytes(auth.signature), OMEGA_VAULT_CONTEXT)).toBe(true);
    expect(mldsaVerify(bytes(auth.publicKey), bytes(m), bytes(auth.signature))).toBe(false);
    const rq = ragequitAuthMessage(4663, P_Q, 99n, 10n, 20n, 30n, ME);
    expect((rq.length - 2) / 2).toBe(32 * 8);
    const cd = quantumWithdrawCalldata({ processor: ME, recipient: TO, feeRecipient: ME, relayFee: 0n, data: '0x' }, Array.from({ length: 24 }, (_, i) => String(i + 1)), pub, auth);
    expect(cd.length).toBeGreaterThan(2 * (1952 + 3309));
    expect(quantumRagequitCalldata({ value: 1n, label: 2n, nullifier: 3n, secret: 4n }, auth).slice(0, 10)).toMatch(/^0x[0-9a-f]{8}$/);
  });
  it('a quantum note’s precommitment commits its one-time key (checkNote)', () => {
    const s = newSecrets();
    const pre = quantumPrecommitment(s.nullifier, s.secret, authKeyHashOfSeed(seed));
    const n = note({ pool: P_Q, nullifier: s.nullifier.toString(), secret: s.secret.toString(), precommitment: pre.toString(), commitment: commitmentOf(10n ** 17n, 77n, pre).toString(), pq: { seed } });
    expect(checkNote(n)).toBeNull();
    expect(checkNote({ ...n, pq: { seed: `0x${'43'.repeat(32)}` } })).toMatch(/precommitment/);
  });
});
