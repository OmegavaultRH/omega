/**
 * Red-team round 2 (2026-12-15) regression tests for the extension background and shared modules.
 * Every test here failed against the code before its fix.
 */
import { describe, expect, it } from 'vitest';
import { keccak256 } from 'viem';
import { checkOrigin } from '../shared/phishing.ts';
import { classifyExternal, isAllowedWebOrigin } from '../shared/sender.ts';
import { KEYS } from '../shared/store.ts';
import { fillTx, MAX_TIP_WEI, WalletRpc } from '../shared/walletRpc.ts';
import { contentSender, makeApp, makeEnv, msg, type MemArea } from './fakeEnv.ts';
import { call, DATA, FROM, ROUTER, swapCreate } from './helpers.ts';

const WEB = { url: 'http://localhost:5173/handoff', origin: 'http://localhost:5173', frameId: 0, tab: { id: 9 } };
const DAPP = 'https://dapp.example';

async function grant(fx: ReturnType<typeof makeEnv>, app: ReturnType<typeof makeApp>, origin = DAPP) {
  fx.origins.add(`${origin}/*`);
  await call(app, 'permissions.grant', { origin });
}

describe('EXT-01: one unreadable job must not silently erase every job (and the idempotency map)', () => {
  it('a corrupt jobs record is never overwritten by the next write', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    const { job } = await call(app, 'jobs.create', swapCreate('idem_ext01_0000000001', fx.now() + 600_000));
    // Simulate a record written by a newer build (unknown field under the strict JobSchema) or bit rot.
    const raw = (await fx.local.get(KEYS.jobs))[KEYS.jobs] as { jobs: Record<string, Record<string, unknown>> };
    raw.jobs[job.id]!.futureField = 1;
    await fx.local.set({ [KEYS.jobs]: raw });
    const before = JSON.stringify(raw);
    const r = await app.handle(msg('jobs.create', swapCreate('idem_ext01_0000000002', fx.now() + 600_000)), { id: fx.env.runtimeId, url: `${fx.env.extensionOrigin}/popup.html`, origin: fx.env.extensionOrigin }, 'internal');
    expect(r.ok).toBe(false);
    expect(JSON.stringify((await fx.local.get(KEYS.jobs))[KEYS.jobs])).toBe(before);
  });

  it('cosmetic keys (audit log) still self-heal so a corrupt log cannot brick every action', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    await fx.local.set({ [KEYS.audit]: { entries: 'garbage' } });
    await call(app, 'onboarding.complete', { choice: 'demo' });
    expect(((await fx.local.get(KEYS.audit))[KEYS.audit] as { entries: unknown[] }).entries).toBeInstanceOf(Array);
  });
});

describe('EXT-02: an unreadable device key record must not be replaced by vault.create', () => {
  it('vault.create refuses while any raw vault record exists', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    await call(app, 'vault.create', { passphrase: 'correct horse battery', label: 'Laptop' });
    const raw = (await fx.local.get(KEYS.vault))[KEYS.vault] as Record<string, unknown>;
    const { kdf: _k, ...older } = raw; // e.g. a record from an older schema without `kdf`
    await fx.local.set({ [KEYS.vault]: older });
    const r = await app.handle(msg('vault.create', { passphrase: 'attacker chosen pass', label: 'New' }), { id: fx.env.runtimeId, url: `${fx.env.extensionOrigin}/popup.html`, origin: fx.env.extensionOrigin }, 'internal');
    expect(r).toMatchObject({ ok: false, error: { code: 'conflict' } });
    expect(((await fx.local.get(KEYS.vault))[KEYS.vault] as { container: string }).container).toBe(raw.container);
  });
});

describe('EXT-03: wall-clock rollback must not keep an unlocked session alive', () => {
  it('a clock set back by a day locks instead of extending the session', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    await call(app, 'vault.create', { passphrase: 'correct horse battery', label: 'Laptop' });
    await call(app, 'vault.unlock', { passphrase: 'correct horse battery' });
    fx.advance(-24 * 3_600_000);
    expect(await app.vault.state()).toBe('locked');
  });

  it('small backwards NTP steps (under 5 s) do not lock', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    await call(app, 'vault.create', { passphrase: 'correct horse battery', label: 'Laptop' });
    await call(app, 'vault.unlock', { passphrase: 'correct horse battery' });
    fx.advance(-2_000);
    expect(await app.vault.state()).toBe('unlocked');
  });
});

describe('EXT-04: review window flood across tabs of one site', () => {
  it('the 3/min review limit is per origin, not per tab', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    await grant(fx, app);
    const results: boolean[] = [];
    for (let tab = 1; tab <= 6; tab++) {
      const r = await app.handle(msg('dapp.review', { tx: { to: ROUTER } }), contentSender(DAPP, { tab: { id: tab } }), 'content');
      results.push(r.ok);
    }
    expect(results.filter(Boolean).length).toBe(3);
    expect(fx.opened.length).toBe(3);
  });
});

describe('EXT-05: wildcard "origins" must never be granted', () => {
  it('isAllowedWebOrigin refuses hosts with * or other non-hostname characters', () => {
    for (const o of ['https://*', 'https://*.evil.com', 'https://exa*mple.com', 'https://a_b.com'])
      expect(isAllowedWebOrigin(new URL(o).origin, false), o).toBe(false);
    for (const o of ['https://app.uniswap.org', 'https://xn--uniswa-grf.org', 'https://example.com:8443', 'https://[::1]']) expect(isAllowedWebOrigin(o, false), o).toBe(true);
  });

  it('permissions.grant for https://* (all sites) is refused before any script is registered', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    fx.origins.add('https://*/*');
    const r = await app.handle(msg('permissions.grant', { origin: 'https://*' }), { id: fx.env.runtimeId, url: `${fx.env.extensionOrigin}/popup.html`, origin: fx.env.extensionOrigin }, 'internal');
    expect(r).toMatchObject({ ok: false, error: { code: 'invalid_payload' } });
    expect(fx.scripts.size).toBe(0);
  });
});

describe('EXT-06: phishing heuristics bypasses', () => {
  const high = (o: string) => checkOrigin(new URL(o).origin).filter((f) => f.severity === 'high').map((f) => f.code);
  it('a short brand registrable used as a subdomain is flagged (aave.com.claim-rewards.xyz)', () => {
    for (const o of ['https://aave.com.claim-rewards.xyz', 'https://lido.fi.airdrop.app', 'https://safe.global.verify.io', 'https://app.aave.com.evil.io']) expect(high(o), o).toContain('brand_in_subdomain');
  });
  it('a hyphenated brand registrable is flagged (lido-fi.com, safe-global.app)', () => {
    for (const o of ['https://lido-fi.com', 'https://safe-global.app', 'https://aave-com.io']) expect(high(o).length, o).toBeGreaterThan(0);
  });
  it('Greek and Cyrillic confusables outside the old table are folded (οpenѕea.io)', () => {
    for (const o of ['https://οpenѕea.io', 'https://ѕаfе.global', 'https://ꮯurve.fi', 'https://ɑɑve.com', 'https://ⅼеdgеr.com']) expect(high(o), o).toContain('lookalike');
  });
  it('no false positives on the real domains and ordinary sites', () => {
    for (const o of ['https://aave.com', 'https://app.aave.com', 'https://lido.fi', 'https://safe.global', 'https://app.safe.global', 'https://example.com', 'https://safety.org', 'https://lidoplatform.com']) expect(high(o), o).toEqual([]);
  });
});

describe('EXT-07: the transaction handed to the wallet must carry the value the user reviewed', () => {
  it('jobs.create refuses tx.value different from material.valueRaw (and non-zero value without valueRaw)', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    const base = swapCreate('idem_ext07_0000000001', fx.now() + 600_000);
    const lying = { ...base, tx: { ...base.tx, value: '100000000000000000000' } };
    await expect(call(app, 'jobs.create', lying)).rejects.toMatchObject({ code: 'invalid_payload' });
    const { valueRaw: _v, ...noValue } = base.material;
    await expect(call(app, 'jobs.create', { ...base, idempotencyKey: 'idem_ext07_0000000002', material: noValue })).rejects.toMatchObject({ code: 'invalid_payload' });
    // Consistent jobs still work, including value 0 with no valueRaw.
    await call(app, 'jobs.create', base);
    await call(app, 'jobs.create', { ...base, idempotencyKey: 'idem_ext07_0000000003', material: noValue, tx: { ...base.tx, value: '0' } });
  });
});

describe('EXT-08: external channel must only accept web pages', () => {
  it('a sender carrying an extension id (another extension, or its content script on the web app) is refused', () => {
    const r = classifyExternal({ ...WEB, id: 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz' }, ['http://localhost:5173'], true);
    expect(r).toMatchObject({ rejected: true });
    expect(classifyExternal(WEB, ['http://localhost:5173'], true)).toMatchObject({ kind: 'external' });
  });
  it('a prerendered or bfcached handoff document cannot consume the single fetch', () => {
    expect(classifyExternal({ ...WEB, documentLifecycle: 'prerender' }, ['http://localhost:5173'], true)).toMatchObject({ rejected: true });
  });
});

describe('EXT-09: hundreds of jobs stay bounded in storage and fast to read and write', () => {
  it('terminal jobs beyond the retention cap are pruned with their payloads; live jobs are never pruned', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    const bigData = `0x${'ab'.repeat(8_000)}`;
    const ids: string[] = [];
    for (let i = 0; i < 300; i++) {
      const c = swapCreate(`idem_ext09_${String(i).padStart(10, '0')}`, fx.now() + 600_000);
      const { job } = await call(app, 'jobs.create', { ...c, material: { ...c.material, calldataHash: keccak256(bigData as `0x${string}`) }, tx: { ...c.tx, data: bigData } });
      if (i >= 5) await call(app, 'jobs.event', { jobId: job.id, event: { type: 'CANCEL' } });
      ids.push(job.id);
      fx.advance(1_000);
    }
    const bytes = JSON.stringify((await fx.local.get(KEYS.jobs))[KEYS.jobs]).length;
    // Chrome's storage.local quota without unlimitedStorage is 10 MiB for the whole extension.
    // Before the fix: 300 jobs x 16 KiB of calldata hex = 4.9 MB and growing without bound.
    expect(bytes).toBeLessThan(1024 * 1024);
    const state = await app.jobs.all();
    for (const id of ids.slice(0, 5)) expect(state.jobs[id], 'live jobs are kept').toBeDefined();
    const t0 = performance.now();
    const list = await call(app, 'jobs.list');
    await call(app, 'jobs.create', swapCreate('idem_ext09_after_00001', fx.now() + 600_000));
    const ms = performance.now() - t0;
    expect(list.length).toBeLessThanOrEqual(206);
    expect(ms).toBeLessThan(400);
  }, 60_000);

  it('a job created while storage is full fails cleanly and leaves the store readable', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    const area = fx.local as MemArea;
    const orig = area.set.bind(area);
    area.set = async (items) => {
      if (JSON.stringify(items).length > 200_000) throw new Error('QUOTA_BYTES quota exceeded');
      return orig(items);
    };
    const bigData = `0x${'cd'.repeat(40_000)}`;
    const c = swapCreate('idem_ext09_quota_0001', fx.now() + 600_000);
    await call(app, 'jobs.create', c);
    await expect(call(app, 'jobs.create', { ...c, idempotencyKey: 'idem_ext09_quota_0002', material: { ...c.material, calldataHash: keccak256(bigData as `0x${string}`) }, tx: { ...c.tx, data: bigData } })).rejects.toBeTruthy();
    expect((await call(app, 'jobs.list')).length).toBe(1);
  });
});

void DATA;

describe('EXT-03b: the built-in wallet session follows the same clock-rollback rule', () => {
  it('a clock set back by a day locks the wallet', async () => {
    const fx = makeEnv();
    const app = makeApp(fx);
    await call(app, 'wallet.create', { password: 'correct horse battery' });
    expect(await app.wallet.store.isUnlocked()).toBe(true);
    fx.advance(-24 * 3_600_000);
    expect(await app.wallet.store.isUnlocked()).toBe(false);
  });
});

describe('EXT-10: fees filled after approval cannot be set freely by the RPC endpoint', () => {
  const rpcWith = (tip: string, base: string) =>
    new WalletRpc('https://rpc.invalid', 1, async (_u, init) => {
      const { method, id } = JSON.parse(init.body) as { method: string; id: number };
      const result: Record<string, unknown> = { eth_chainId: '0x1', eth_getTransactionCount: '0x0', eth_getBlockByNumber: { baseFeePerGas: base }, eth_maxPriorityFeePerGas: tip, eth_estimateGas: '0x5208' };
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id, result: result[method] }) };
    });
  const tx = { from: FROM, to: ROUTER, data: '0x', value: 0n };
  it('a 1,000,000 gwei tip is clamped to the ceiling', async () => {
    const f = await fillTx(rpcWith(`0x${(10n ** 24n).toString(16)}`, '0x3b9aca00'), tx);
    expect(f.maxPriorityFeePerGas).toBe(MAX_TIP_WEI);
  });
  it('an implausible base fee refuses instead of signing', async () => {
    await expect(fillTx(rpcWith('0x3b9aca00', `0x${(10n ** 22n).toString(16)}`), tx)).rejects.toMatchObject({ code: 'unavailable' });
  });
  it('normal fees pass through unchanged', async () => {
    const f = await fillTx(rpcWith('0x77359400', '0x3b9aca00'), tx);
    expect(f.maxPriorityFeePerGas).toBe(2_000_000_000n);
    expect(f.maxFeePerGas).toBe(2n * 1_000_000_000n + 2_000_000_000n);
  });
});
