import { describe, expect, it } from 'vitest';
import { decodeFunctionData, type Address } from 'viem';
import { ACTIVATION_LEGACY_ABI, ACTIVATION_UNIVERSAL_ABI, activationCall, activationState, activationTargetName, formatActivationCountdown, formatCet, formatUtcSeconds, readSwapActivation, simulateActivation } from './swapActivation.ts';
import type { ReadClient } from './read.ts';

// Synthetic adapters; venue addresses are the real 4663 venue addresses (names only).
const UNI = '0x00000000000000000000000000000000000ada01' as Address;
const LEG = '0x00000000000000000000000000000000000ada02' as Address;
const ROUTER = '0xcaf681a66d020601342297493863e78c959e5cb2' as Address;
const PM = '0x8366a39cc670b4001a1121b8f6a443a643e40951' as Address;
const HOOK = '0xb496109611aafb4f4b3792fff19f7bc80e5d65cc' as Address;
const GONE = '0x00000000000000000000000000000000000dead1' as Address;
const T0 = 1_797_528_000;

function client(o: { now: number; latest?: bigint; venues: Record<string, { kind: number; eta: number; enabled?: boolean; cancelled?: boolean }>; routers: Record<string, { eta: number; enabled?: boolean }>; logRanges?: [bigint, bigint][]; revert?: string }): ReadClient {
  const latest = o.latest ?? 1_000_000n;
  return {
    chain: { id: 4663 },
    provider: 'synthetic',
    client: {
      getBlock: async () => ({ number: latest, timestamp: BigInt(o.now) }),
      getLogs: async ({ address, fromBlock, toBlock }: { address: string; fromBlock: bigint; toBlock: bigint }) => {
        o.logRanges?.push([fromBlock, toBlock]);
        if (fromBlock !== 0n) return [];
        if (address.toLowerCase() === UNI) return Object.entries(o.venues).map(([venue, v]) => ({ args: { venue, kind: v.kind, eta: BigInt(v.eta) } }));
        return Object.entries(o.routers).map(([router, r]) => ({ args: { router, eta: BigInt(r.eta) } }));
      },
      readContract: async ({ functionName, args }: { functionName: string; args: [string] }) => {
        const a = args[0].toLowerCase();
        const v = o.venues[a];
        const r = o.routers[a];
        switch (functionName) {
          case 'venueEta':
            return BigInt(v!.enabled || v!.cancelled ? 0 : v!.eta);
          case 'venueEnabled':
            return !!v!.enabled;
          case 'venueKindPlusOne':
            return v!.cancelled ? 0 : v!.kind + 1;
          case 'routerEta':
            return BigInt(r!.enabled ? 0 : r!.eta);
          case 'routerEnabled':
            return !!r!.enabled;
        }
        throw new Error(functionName);
      },
      simulateContract: async () => {
        if (o.revert) throw Object.assign(new Error('x'), { shortMessage: o.revert });
        return {};
      },
    },
  } as unknown as ReadClient;
}

describe('swap activation', () => {
  it('state follows the contract: enabled → on; eta 0 → withdrawn; else by the chain clock (second exact)', () => {
    expect(activationState(true, 0, T0)).toBe('on');
    expect(activationState(false, 0, T0)).toBe('withdrawn');
    expect(activationState(false, T0 + 1, T0)).toBe('waiting');
    expect(activationState(false, T0, T0)).toBe('ready');
  });

  it('reads every proposal with its live state, universal venues first, then the legacy router', async () => {
    const rc = client({
      now: T0 + 100,
      venues: { [ROUTER]: { kind: 0, eta: T0 + 50 }, [PM]: { kind: 1, eta: T0 + 500 }, [HOOK]: { kind: 3, eta: T0, enabled: true }, [GONE]: { kind: 2, eta: T0, cancelled: true } },
      routers: { [ROUTER]: { eta: T0 + 200 } },
    });
    const s = await readSwapActivation(rc, { universal: UNI, legacy: LEG, fromBlock: 0n });
    expect(s.chainTime).toBe(T0 + 100);
    const by = (c: string, t: string) => s.items.find((i) => i.contract === c && i.target === t)!;
    expect(by('universal', ROUTER)).toMatchObject({ state: 'ready', kind: 0, name: 'Uniswap v3 router', eta: T0 + 50 });
    expect(by('universal', PM)).toMatchObject({ state: 'waiting', kind: 1, eta: T0 + 500 });
    expect(by('universal', HOOK)).toMatchObject({ state: 'on', name: 'Pons v3 pools (Uniswap v4 hook)' });
    expect(by('universal', GONE).state).toBe('withdrawn');
    expect(by('legacy', ROUTER)).toMatchObject({ state: 'waiting', kind: null, eta: T0 + 200, adapter: LEG });
    expect(s.items.at(-1)!.contract).toBe('legacy');
  });

  it('searches logs in chunks the public RPC accepts (100,000 blocks)', async () => {
    const logRanges: [bigint, bigint][] = [];
    await readSwapActivation(client({ now: T0, latest: 250_000n, venues: {}, routers: {}, logRanges }), { universal: UNI, legacy: null, fromBlock: 0n });
    expect(logRanges).toEqual([
      [0n, 99_999n],
      [100_000n, 199_999n],
      [200_000n, 250_000n],
    ]);
  });

  it('builds enableVenue / enableRouter to the right contract, no value', () => {
    const u = activationCall({ contract: 'universal', adapter: UNI, target: PM });
    expect(u.to).toBe(UNI);
    expect(u.value).toBe(0n);
    expect(decodeFunctionData({ abi: ACTIVATION_UNIVERSAL_ABI, data: u.data })).toMatchObject({ functionName: 'enableVenue', args: ['0x8366a39CC670B4001A1121B8F6A443A643e40951'] });
    const l = activationCall({ contract: 'legacy', adapter: LEG, target: ROUTER });
    expect(decodeFunctionData({ abi: ACTIVATION_LEGACY_ABI, data: l.data })).toMatchObject({ functionName: 'enableRouter' });
  });

  it('dry-run explains a refusal in plain words', async () => {
    const it = { contract: 'universal' as const, adapter: UNI, target: PM };
    expect(await simulateActivation(client({ now: T0, venues: {}, routers: {} }), it, ROUTER)).toBeNull();
    expect(await simulateActivation(client({ now: T0, venues: {}, routers: {}, revert: 'reverted with VenueTimelocked(0x..., 1797528448)' }), it, ROUTER)).toMatch(/waiting period has not ended/);
    expect(await simulateActivation(client({ now: T0, venues: {}, routers: {}, revert: 'VenueNotProposed' }), it, ROUTER)).toMatch(/no longer waiting/);
  });

  it('formats times to the second in UTC and CET, and counts down', () => {
    expect(formatUtcSeconds(1_797_528_443)).toBe('17 Dec 2026, 17:27:23 UTC');
    expect(formatCet(1_797_528_443)).toBe('17 Dec 2026, 18:27:23 CET');
    expect(formatActivationCountdown(0)).toBe('now');
    expect(formatActivationCountdown(65)).toBe('1 min 05 s');
    expect(formatActivationCountdown(3 * 86_400 + 3600 + 120)).toBe('3 d 1 h 02 min');
  });

  it('names the known 4663 venues', () => {
    expect(activationTargetName(4663, 'universal', '0x8bceaa40b9acdfaedf85adf4ff01f5ad6517937f', 4).name).toBe('Uniswap v2');
    expect(activationTargetName(4663, 'universal', '0xe5e702641ea86f4ae6cc3cdaed2b886f976be044', 3).name).toMatch(/Pons v2 graduated/);
    expect(activationTargetName(4663, 'legacy', ROUTER, null).name).toMatch(/first swap adapter/);
  });
});

describe('swap router add-on selection (router live on 4663 since 2026-12-16)', () => {
  it('the apps use the deployed OmegaSwapRouter and its own Pons venue', async () => {
    const m = await import('./index.ts');
    const R = '0x87fac6d157bbbfa79ff2eaa1e09122e4cbb1058b';
    expect(m.SWAP_ROUTER_DEPLOYMENTS[4663]?.toLowerCase()).toBe(R);
    expect(m.canDeliverEth(4663)).toBe(true);
    expect(m.UNIVERSAL_ADAPTER_DEPLOYMENTS[4663]?.toLowerCase()).toBe(R);
    expect(m.PONS_V2_VENUE_DEPLOYMENTS[4663]?.toLowerCase()).toBe('0x97d011787039e203b92545da7418c44fd26641e7');
    expect(m.isSwapRouter(4663, R)).toBe(true);
    expect(m.isSwapRouter(4663, '0xdd17f1512e0613557ec0df630fc0ecfc8c747250')).toBe(false);
    expect(m.universalSwapTypedData(R, 4663, {} as never).domain.name).toBe('OmegaSwapRouter');
  });
});
