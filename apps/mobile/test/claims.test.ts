/**
 * Claims the phone app makes, checked: the Send tab's public and stealth sends, the "where the money goes" view of
 * the public API, and the rule that every feature label comes from the registry in @omega/domain.
 * Synthetic addresses only: no network, no real keys, nothing signed or sent.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { phoneAvailability, phoneWalletAvailability } from '../src/lib/phoneAvailability';
import { STORE_BUILD_READY_ON_PHONE } from '../src/lib/storeBuild';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { decodeFunctionData, encodeAbiParameters, erc20Abi, pad, toHex, type Hex } from 'viem';
import { ANNOUNCEMENT_TOPIC, ERC5564_ANNOUNCER_ADDRESS, getChain, type ReadClient } from '@omega/chain';
import { AVAILABILITY_LABELS, ECONOMICS_LIVE, FEATURES, FEE_SCHEDULE, getFeature, omegaToken, type FeatureId } from '@omega/domain';
import { createStealthApi } from '@omega/sdk/stealth';
import { buildRevokeTx } from '@omega/security';
import { parseSendAmount, publicSendIntent, stealthAnnounceIntent, stealthPaymentIntent, type SendAsset } from '../src/lib/sendIntent';
import { demoStealthKeys, forgetKeys, scanIncoming } from '../src/lib/stealthReceive';
import { revenueView } from '../src/lib/transparency';
import { readTransparencySummary } from '../src/chain/reads';
import { registryTokens } from '../src/lib/anyToken';
import { DEMO_ADDR } from '../src/lib/demoAddresses';

const ME = DEMO_ADDR.savings as `0x${string}`;
const FRIEND = DEMO_ADDR.exchange as `0x${string}`;
const USDG = registryTokens().find((t) => t.symbol === 'USDG')!;
const USDG_ASSET: SendAsset = { symbol: 'USDG', address: USDG.address, decimals: USDG.decimals };
const ETH: SendAsset = { symbol: 'ETH' };

describe('Send tab: amounts', () => {
  it('parses amounts in the asset’s decimals and explains every refusal plainly', () => {
    expect(parseSendAmount('', ETH, null)).toEqual({ amount: null, error: null });
    expect(parseSendAmount('0.25', ETH, null)).toEqual({ amount: 250_000_000_000_000_000n, error: null });
    expect(parseSendAmount('12.5', USDG_ASSET, null).amount).toBe(12n * 10n ** BigInt(USDG.decimals) + 5n * 10n ** BigInt(USDG.decimals - 1));
    expect(parseSendAmount('0', ETH, null).error).toBe('Enter an amount above zero.');
    expect(parseSendAmount('1.5', ETH, 10n ** 18n).error).toBe('More than you have (1 ETH).');
    expect(parseSendAmount('1', ETH, 10n ** 18n).error).toBeNull();
    const bad = parseSendAmount('1.2.3', ETH, null);
    expect(bad.amount).toBeNull();
    expect(bad.error).toBeTruthy();
    expect(bad.error).not.toMatch(/undefined|NaN|Error:/);
  });
});

describe('Send tab: public send (logic; on the phone: mobile-wallet-send)', () => {
  it('ETH goes straight to the recipient with exactly the amount', () => {
    const i = publicSendIntent(ME, FRIEND, ETH, 250_000_000_000_000_000n);
    expect(i).toMatchObject({ chainId: 4663, from: ME, to: FRIEND, value: 250_000_000_000_000_000n, title: 'Send ETH', kind: 'transfer' });
    expect(i.data).toBeUndefined();
    expect(i.material).toMatchObject({ assetId: '4663:native', amountRaw: '250000000000000000', valueRaw: '250000000000000000', recipient: FRIEND.toLowerCase() });
  });

  it('a token send calls transfer(recipient, amount) on the token and sends no ETH', () => {
    const i = publicSendIntent(ME, FRIEND, USDG_ASSET, 1_000_000n);
    expect(i.to).toBe(USDG.address);
    expect(i.value).toBe(0n);
    const d = decodeFunctionData({ abi: erc20Abi, data: i.data! });
    expect(d.functionName).toBe('transfer');
    expect(d.args).toEqual([FRIEND, 1_000_000n]);
    expect(i.material.recipient).toBe(FRIEND.toLowerCase());
    expect(i.material.calldataHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(() => publicSendIntent(ME, FRIEND, ETH, 0n)).toThrow();
  });
});

describe('Send tab: stealth send (Live), end to end with the recipient’s scan', () => {
  const rc4663 = (logs: unknown[] = []): ReadClient =>
    ({
      chain: getChain(4663)!,
      provider: 'fake',
      client: {
        getBlock: async () => ({ number: 1_000n }),
        getBlockNumber: async () => 1_100n,
        readContract: async () => '0x',
        request: async () => logs,
      },
    }) as unknown as ReadClient;

  it('pays a fresh one-time address, announces it, and only the recipient finds it', async () => {
    const keys = demoStealthKeys();
    const api = createStealthApi(rc4663());
    const prep = await api.prepareSend({ metaAddress: keys.stealthMetaAddress }, { kind: 'native', amount: 10n ** 16n });
    const again = await api.prepareSend({ metaAddress: keys.stealthMetaAddress }, { kind: 'native', amount: 10n ** 16n });
    expect(prep.stealthAddress).not.toBe(again.stealthAddress); // a new address every time

    const pay = stealthPaymentIntent(ME, prep, ETH, 10n ** 16n);
    expect(pay).toMatchObject({ to: prep.stealthAddress, value: 10n ** 16n, title: 'Stealth send · 1 of 2' });
    const ann = stealthAnnounceIntent(ME, prep);
    expect(ann.to.toLowerCase()).toBe(ERC5564_ANNOUNCER_ADDRESS.toLowerCase());
    expect(ann.value).toBe(0n);
    expect(ann.material.amountRaw).toBe('0');

    // The announcement as it would appear on chain, mixed with someone else's payment.
    const log = (block: bigint, stealth: `0x${string}`, eph: Hex, tag: number) => ({
      address: ERC5564_ANNOUNCER_ADDRESS.toLowerCase(),
      topics: [ANNOUNCEMENT_TOPIC, pad('0x01', { size: 32 }), pad(stealth.toLowerCase() as Hex, { size: 32 }), pad(ME.toLowerCase() as Hex, { size: 32 })],
      data: encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [eph, `0x${tag.toString(16).padStart(2, '0')}`]),
      blockNumber: toHex(block),
      blockHash: pad(toHex(block), { size: 32 }),
      transactionHash: pad(toHex(block + 7n), { size: 32 }),
      logIndex: '0x0',
    });
    const stranger = await api.prepareSend({ metaAddress: demoStealthKeys().stealthMetaAddress }, { kind: 'native', amount: 1n });
    const logs = [log(900n, stranger.stealthAddress, stranger.ephemeralPublicKey, stranger.viewTag), log(950n, prep.stealthAddress, prep.ephemeralPublicKey, prep.viewTag)];
    const found = await scanIncoming(rc4663(logs), keys, { fromBlock: 0n });
    expect(found.payments.map((p) => p.stealthAddress.toLowerCase())).toEqual([prep.stealthAddress.toLowerCase()]);
    forgetKeys(keys);
  });

  it('a token stealth send transfers the token to the one-time address', async () => {
    const keys = demoStealthKeys();
    const prep = await createStealthApi(rc4663()).prepareSend({ metaAddress: keys.stealthMetaAddress }, { kind: 'erc20', token: USDG.address, amount: 5_000_000n });
    const pay = stealthPaymentIntent(ME, prep, USDG_ASSET, 5_000_000n);
    expect(pay.to.toLowerCase()).toBe(USDG.address.toLowerCase());
    expect(decodeFunctionData({ abi: erc20Abi, data: pay.data! }).args).toEqual([prep.stealthAddress, 5_000_000n]);
    expect(pay.material.recipient).toBe(prep.stealthAddress.toLowerCase());
    forgetKeys(keys);
  });
});

describe('Security: remove a spending permission (Live)', () => {
  it('the Risk screen’s revoke is approve(spender, 0) on the token, sending no ETH', () => {
    const tx = buildRevokeTx(4663, { token: USDG.address, spender: FRIEND, kind: 'erc20' } as Parameters<typeof buildRevokeTx>[1]);
    expect(tx.to).toBe(USDG.address.toLowerCase());
    expect(tx.value).toBe(0n);
    const d = decodeFunctionData({ abi: erc20Abi, data: tx.data as Hex });
    expect(d.functionName).toBe('approve');
    expect(d.args).toEqual([FRIEND, 0n]);
  });
});

describe('Rewards & proof: where the money goes (public API)', () => {
  // The exact shape api.omegavault.tech/v1/revenue/summary returned on 2026-12-15 (no Omega fee charged yet).
  const PROD_EMPTY = { apiVersion: '1', period: 'all', range: { from: null, to: null }, provenance: { source: 'onchain', chainId: 4663, fromBlock: '0', toBlock: '0', finalizedBlock: '138641857', indexed: false }, byAsset: [], fiat: null };

  it('no fees charged yet → an honest empty state, never a zero total', () => {
    expect(revenueView(PROD_EMPTY)).toEqual({ kind: 'empty', block: null });
  });

  it('amounts stay per asset and are formatted from base units (truncated, never rounded up)', () => {
    const v = revenueView({ provenance: { toBlock: '1234' }, byAsset: [{ asset: { symbol: 'USDG', decimals: 6 }, received: '5000', realized: '2000', pending: '2000' }, { asset: { symbol: 'ETH', decimals: 18 }, received: '1999999999999999', realized: '0', pending: '1999999999999999' }] });
    expect(v).toEqual({
      kind: 'rows',
      block: '1234',
      rows: [
        { symbol: 'USDG', received: '0.005000', settled: '0.002000', pending: '0.002000' },
        { symbol: 'ETH', received: '0.001999', settled: '0.000000', pending: '0.001999' },
      ],
    });
  });

  it('refuses anything that is not the documented shape, with a plain message', () => {
    expect(() => revenueView(null)).toThrow(/could not read/);
    expect(() => revenueView({ byAsset: [{ asset: { symbol: 'X', decimals: 6 }, received: '-1', realized: '0', pending: '0' }] })).toThrow(/amount we could not read/);
  });

  it('reads the live API by default and says plainly when it does not answer', async () => {
    const urls: string[] = [];
    const ok = (async (u: string) => {
      urls.push(u);
      return { ok: true, status: 200, json: async () => PROD_EMPTY };
    }) as unknown as typeof fetch;
    expect(await readTransparencySummary(ok)).toEqual({ kind: 'empty', block: null });
    expect(urls[0]).toBe('https://api.omegavault.tech/v1/revenue/summary?chainId=4663');
    const down = (async () => ({ ok: false, status: 503, json: async () => ({}) })) as unknown as typeof fetch;
    await expect(readTransparencySummary(down)).rejects.toThrow('The public API did not answer (status 503). Try again later.');
    await expect(readTransparencySummary(ok, 'http://evil.example')).rejects.toThrow(/https/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Source checks: labels come from the registry, no internal ids or banned words in what users read.

const ROOT = path.resolve(__dirname, '..');
const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(path.join(d, f)).isDirectory() ? walk(path.join(d, f)) : /\.tsx?$/.test(f) ? [path.join(d, f)] : []));
const SOURCES = [...walk(path.join(ROOT, 'app')), ...walk(path.join(ROOT, 'src'))].map((f) => ({ f: path.relative(ROOT, f), s: readFileSync(f, 'utf8') }));
/** Source without comments: what can reach the screen. */
const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

describe('labels and wording on screen', () => {
  it('no screen hard-codes a feature label: every AvailabilityTag state comes from the registry', () => {
    const hard = SOURCES.flatMap(({ f, s }) => [...code(s).matchAll(/AvailabilityTag state=["'](Live|Launching soon|Coming soon)["']/g)].map(() => f));
    expect(hard).toEqual([]);
  });

  it('every registry id the app asks for exists', () => {
    const ids = new Set(FEATURES.map((f) => f.id));
    const used = SOURCES.flatMap(({ s }) => [...s.matchAll(/(?:getFeature\(|FeatureTag id=|feature: )['"]([a-z0-9-]+)['"]/g)].map((m) => m[1]!));
    expect(used.length).toBeGreaterThan(20);
    expect(used.filter((id) => !ids.has(id as FeatureId))).toEqual([]);
  });

  it('internal blocker ids (B-004 …) never appear in text a user reads', () => {
    const leaks = SOURCES.flatMap(({ f, s }) => code(s).split('\n').filter((l) => /B-0\d\d/.test(l) && !/blockers[=:]/.test(l)).map((l) => `${f}: ${l.trim().slice(0, 80)}`));
    expect(leaks).toEqual([]);
  });

  it('no banned wording in the app or its store drafts', () => {
    const store = ['store/metadata.md', 'store/screenshots.md'].map((f) => ({ f, s: readFileSync(path.join(ROOT, f), 'utf8').replace(/^- Never:.*$/m, '').replace(/^Not allowed in store art:.*$/m, '') }));
    const bad = /prototype|\baudited\b|\baudit\b|not reviewed|quantum-proof|anonymous|untraceable|quantum-encrypted|MEV protection|without a trail/i;
    const hits = [...SOURCES.map(({ f, s }) => ({ f, s: code(s) })), ...store].filter(({ s }) => bad.test(s)).map(({ f, s }) => `${f}: ${s.match(bad)![0]}`);
    expect(hits).toEqual([]);
  });

  it('the fee split line matches the founder’s fixed 40/50/10 and the deposit fee matches the fee table', () => {
    const rewards = readFileSync(path.join(ROOT, 'app/rewards.tsx'), 'utf8');
    expect(rewards).toContain('40% BUYS AND BURNS HOODLOCK $LOCK · 50% TO PEOPLE WHO LOCK $OMEGA ON HOODLOCK (WEEKLY) · 10% TEAM');
    expect(rewards).not.toMatch(/NOT APPROVED/);
    expect(FEE_SCHEDULE.find((f) => f.key === 'POOL_DEPOSIT')!.startingBps).toBe(25);
  });

  it('the screens that claim a state agree with the registry today', () => {
    const want: [FeatureId, string][] = [
      ['stealth-addresses', 'Live'], ['allowance-review', 'Live'], ['hoodlock-actions', 'Live'], ['hoodlock-read', 'Live'], ['public-swap', 'Live'], ['partner-bridges', 'Live'],
      ['pq-vault', 'Live'], ['device-authorization', 'Live'], ['vault-recovery', 'Live'], ['protected-liquidity', 'Live'], ['weekly-rewards', ECONOMICS_LIVE.rewards ? 'Live' : 'Launching soon'], ['revenue-split', ECONOMICS_LIVE.buyback ? 'Live' : 'Launching soon'], ['governed-fees', 'Live'], ['omega-dex', 'Live'],
      ['privacy-pools', 'Live'], ['private-sends', 'Live'], ['walletconnect', 'Live'], ['omega-token', omegaToken() ? 'Live' : 'Coming soon'], ['mobile', 'Coming soon'],
      ['mobile-wallet-send', 'Coming soon'], ['mobile-wallet-swap', 'Coming soon'],
    ];
    for (const [id, state] of want) expect([id, getFeature(id).availability]).toEqual([id, state]);
  });

  it('WalletConnect is live on the website only: phone screens label it with the phone app, never the web entry', () => {
    for (const f of ['app/connect.tsx', 'app/stealth.tsx', 'src/ui/review.tsx']) expect(code(readFileSync(path.join(ROOT, f), 'utf8')), f).not.toMatch(/getFeature\('walletconnect'\)|FeatureTag id="walletconnect"/);
  });

  it('phone-wallet sends and swaps take their label from the mobile-wallet registry entries, never a hard-coded Live', () => {
    const move = code(readFileSync(path.join(ROOT, 'app/(tabs)/move.tsx'), 'utf8'));
    const swap = code(readFileSync(path.join(ROOT, 'app/(tabs)/swap.tsx'), 'utf8'));
    expect(move).toContain('phoneSendAvailability');
    expect(move).not.toMatch(/availability: ['"]Live['"]/);
    expect(swap).toContain('<FeatureTag id="mobile-wallet-swap" />');
    expect(swap).not.toContain('<FeatureTag id="public-swap" />');
    // In the registry, a phone-wallet action is never shown as more available than the app itself.
    const rank = (id: FeatureId) => AVAILABILITY_LABELS.indexOf(getFeature(id).availability);
    for (const id of ['mobile-wallet-send', 'mobile-wallet-swap'] as const) expect(rank(id)).toBeGreaterThanOrEqual(rank('mobile'));
    // The store build is the release those entries wait for: the phone wallet and its vault are available in it
    // (src/lib/storeBuild.ts), never more available than the website's own entry.
    expect(phoneWalletAvailability()).toBe(STORE_BUILD_READY_ON_PHONE.has('mobile-wallet-send') ? 'Live' : getFeature('mobile-wallet-send').availability);
    expect(phoneAvailability('pq-vault')).toBe(getFeature('pq-vault').availability);
  });

  it('phone vault approvals: labels from the registry, capped like every phone-signed action; every step goes through the shared review', () => {
    for (const id of ['device-authorization', 'vault-recovery'] as const) expect(phoneAvailability(id)).toBe(STORE_BUILD_READY_ON_PHONE.has(id) ? getFeature(id).availability : getFeature('mobile-wallet-send').availability);
    const files = ['app/vault/manage.tsx', 'app/vault/recover.tsx', 'app/devices.tsx', 'app/pair/show.tsx'].map((f) => [f, code(readFileSync(path.join(ROOT, f), 'utf8'))] as const);
    for (const [f, s] of files) {
      expect([f, /phoneAvailability\('(pq-vault|device-authorization|vault-recovery)'\)/.test(s)]).toEqual([f, true]);
      expect([f, /<VaultStepsReview/.test(s)]).toEqual([f, true]);
      // No screen claims these are unavailable on the phone any more (they are built and fork-tested).
      expect([f, /approving (a new device )?from the phone is coming soon/i.test(s)]).toEqual([f, false]);
    }
    const review = readFileSync(path.join(ROOT, 'src/ui/vaultReview.tsx'), 'utf8');
    expect(review).toContain('allChecksPass');
    expect(review).toContain('<HandOff');
  });
});
