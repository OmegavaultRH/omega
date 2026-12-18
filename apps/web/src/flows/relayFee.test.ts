/**
 * Relay routes and the Omega fee (docs/relay-fee.md). Today (no Omega Relay contract in the deployments file) Relay
 * routes carry no Omega fee and deposit straight into the pinned depository. Once the contract exists and the live
 * table charges BRIDGE_FAST, Relay is quoted for the deposit and the deposit goes through the contract, fee on top.
 */
import { readFileSync } from 'node:fs';
import { decodeFunctionData, encodeFunctionData, erc20Abi, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { decodeRelayFeeWrapperCall, defaultFeeTable, RELAY_DEPOSITORY_ABI, splitRelayAmount, type FeeTable, type FetchLike } from '@omega/chain';
import { relayOmegaFee } from './fees.ts';
import { compareRoutes, partnerSpender, planRelay } from './partnerBridge.ts';

const fx = (n: string) => JSON.parse(readFileSync(new URL(`../../../../packages/chain/src/fixtures/partner/${n}`, import.meta.url), 'utf8'));
const DEAD = '0x000000000000000000000000000000000000dEaD' as const;
const W = '0x00000000000000000000000000000000000e1a01' as const;
const NOW = 1797277600_000;

function cut(name: string, deposit: bigint) {
  const raw = fx(name);
  raw.details.currencyIn.amount = deposit.toString();
  if (raw.protocol?.v2?.paymentDetails) raw.protocol.v2.paymentDetails.amount = deposit.toString();
  for (const s of raw.steps) {
    const t = s.items[0].data;
    if (s.id === 'approve') {
      const d = decodeFunctionData({ abi: erc20Abi, data: t.data as Hex });
      t.data = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [d.args[0] as `0x${string}`, deposit] });
    } else {
      const d = decodeFunctionData({ abi: RELAY_DEPOSITORY_ABI, data: t.data as Hex });
      if (d.functionName === 'depositNative') t.value = deposit.toString();
      else t.data = encodeFunctionData({ abi: RELAY_DEPOSITORY_ABI, functionName: 'depositErc20', args: [d.args[0], d.args[1], deposit, d.args[3]] });
    }
  }
  return raw;
}

const onchain = (bps: number): FeeTable => {
  const t = defaultFeeTable(4663);
  return { ...t, source: 'onchain', rows: t.rows.map((r) => (r.product.key === 'BRIDGE_FAST' ? { ...r, bps } : r)) } as FeeTable;
};

describe('Relay Omega fee switch', () => {
  it('the deployed Omega Relay contract charges the on-chain BRIDGE_FAST rate', () => {
    expect(relayOmegaFee(onchain(10), 4663)).toEqual({ wrapper: '0xE5f2e610B0ca97e57E775F850e01e74AeCAc4b87', bps: 10 });
  });

  it('contract given but table not on chain, or rate 0: no fee', () => {
    expect(relayOmegaFee({ ...onchain(10), source: 'default' } as unknown as FeeTable, 4663, W)).toBeUndefined();
    expect(relayOmegaFee(onchain(0), 4663, W)).toBeUndefined();
    expect(relayOmegaFee(onchain(10), 4663, W)).toEqual({ wrapper: W, bps: 10 });
  });

  it('without the contract the Relay route stays direct to the pinned depository, "Omega fee: none yet"', async () => {
    const req = { originChainId: 4663, destinationChainId: 1, asset: 'ETH' as const, amount: 10n ** 17n, depositor: DEAD, recipient: DEAD };
    const fetchFn: FetchLike = async (url) => ({ ok: true, status: 200, json: async () => (url.includes('across') ? {} : fx('relay-quote-eth-4663-1.json')) });
    const rows = await compareRoutes(req, { challengeSeconds: 1, fetchFn, now: NOW });
    expect(rows[2]!.relayOmega).toBeUndefined();
    expect(rows[2]!.feeText).toMatch(/Omega fee: none yet/);
    const steps = planRelay(rows[2]!.relay!, DEAD, undefined, NOW + 1000, rows[2]!.relayOmega);
    expect(steps.at(-1)!.tx.to).toBe('0x4cd00e387622c35bddb9b4c962c136462338bc31');
  });

  it('with the contract: Relay is quoted for the deposit, the deposit goes through the contract with the fee on top', async () => {
    const gross = 10n ** 17n;
    const s = splitRelayAmount(gross, 10);
    const bodies: string[] = [];
    const fetchFn: FetchLike = async (url, init) => {
      if (init?.body && !url.includes('across')) bodies.push(init.body);
      return { ok: true, status: 200, json: async () => (url.includes('across') ? {} : cut('relay-quote-eth-4663-1.json', s.deposit)) };
    };
    const req = { originChainId: 4663, destinationChainId: 1, asset: 'ETH' as const, amount: gross, depositor: DEAD, recipient: DEAD };
    const rows = await compareRoutes(req, { challengeSeconds: 1, fetchFn, now: NOW, relayFee: { wrapper: W, bps: 10 } });
    const row = rows[2]!;
    expect(row.status).toBe('ok');
    expect(JSON.parse(bodies[0]!).amount).toBe(s.deposit.toString());
    expect(JSON.parse(bodies[0]!).appFees).toBeUndefined();
    expect(row.relayOmega).toMatchObject({ wrapper: W, bps: 10, gross, deposit: s.deposit, fee: s.fee });
    expect(row.omegaFee).toBe(s.fee);
    expect(row.feeText).toMatch(/Omega Relay contract/);
    const steps = planRelay(row.relay!, DEAD, undefined, NOW + 1000, row.relayOmega);
    expect(steps.map((x) => x.id)).toEqual(['partner_deposit']);
    const dep = steps[0]!;
    expect(dep.tx.to).toBe(W);
    expect(dep.tx.value).toBe(s.deposit + s.fee);
    expect(dep.checks.every((c) => c.ok)).toBe(true);
    expect(decodeRelayFeeWrapperCall(dep.tx.data)).toMatchObject({ depositAmount: s.deposit, orderId: row.relay!.orderId });
  });

  it('USDG with the contract: the approval goes to the contract for deposit + fee, never to the depository', async () => {
    const s = splitRelayAmount(10_000_000n, 10);
    const fetchFn: FetchLike = async (url) => ({ ok: true, status: 200, json: async () => (url.includes('across') ? {} : cut('relay-quote-usdg-4663-1.json', s.deposit)) });
    const rows = await compareRoutes({ originChainId: 4663, destinationChainId: 1, asset: 'USDG', amount: 10_000_000n, depositor: DEAD, recipient: DEAD }, { challengeSeconds: 1, fetchFn, now: NOW, relayFee: { wrapper: W, bps: 10 } });
    const row = rows[2]!;
    expect(partnerSpender(row)).toBe(W);
    const steps = planRelay(row.relay!, DEAD, 0n, NOW + 1000, row.relayOmega);
    expect(steps.map((x) => x.id)).toEqual(['approve', 'partner_deposit']);
    const a = decodeFunctionData({ abi: erc20Abi, data: steps[0]!.tx.data });
    expect([String(a.args[0]).toLowerCase(), a.args[1]]).toEqual([W, s.deposit + s.fee]);
    expect(steps.every((x) => x.checks.every((c) => c.ok))).toBe(true);
  });
});
