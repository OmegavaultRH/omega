/**
 * Derives the Core input and the honest status line from app state. Demo data and real reads never mix:
 * mode 'demo' uses lib/demo only; mode 'watch' uses read-only chain data only; no vault is deployed anywhere, so a
 * watched address always shows "no vault" for the protected side.
 */
import { useMemo } from 'react';
import type { CoreInput, CoreState, Destination } from '@omega/design/geometry';
import { formatFixed } from '@omega/design/geometry';
import { demoState, type DemoState } from '../lib/demo';
import type { BalanceRead } from '@omega/chain';
import type { Loadable } from '../chain/reads';

export const DESTINATIONS: Destination[] = [
  { id: 'protect', label: 'Protect' },
  { id: 'privacy', label: 'Privacy' },
  { id: 'activity', label: 'Activity' },
  { id: 'security', label: 'Security' },
  { id: 'proof', label: 'Proof' },
];

export const STALE_AFTER_MS = 2 * 60_000;

export interface PrimaryAction {
  label: string;
  hint: string;
  route: string;
  tone: 'primary' | 'signal' | 'secondary';
  dashed?: boolean;
}

export interface CoreModel {
  input: CoreInput;
  title: string;
  subtitle: string;
  nowWord: string;
  nowText: string;
  demo: DemoState | null;
  vaultRow: { value: string; unit: string; sub?: string; state: 'known' | 'none' | 'unknown' };
  walletRow: { value: string; unit: string; sub?: string; state: 'known' | 'unknown' | 'disconnected' };
  primary: PrimaryAction;
  freshness?: string;
  proof: { label: string; value: string }[];
  /** Printed next to the hatch on the vault row, e.g. "+0.5000 ETH NOT FINAL". */
  pendingHatched?: string;
}

const fmt = (raw: bigint, dec = 18, dp = 4) => formatFixed(raw, dec, dp).text;

export function useCoreModel(args: { mode: 'none' | 'demo' | 'watch'; scenario: DemoState['scenario']; watched: { address: string; chainId: number } | null; balance: Loadable<BalanceRead>; hasDeviceKey: boolean; now: number; own?: boolean }): CoreModel {
  const { mode, scenario, watched, balance, hasDeviceKey, now, own = false } = args;
  return useMemo(() => {
    if (mode === 'demo') {
      const d = demoState(scenario);
      const state: CoreState = scenario === 'demo' ? 'demo' : scenario;
      const input: CoreInput = {
        state,
        vaultName: d.vault.label,
        vaultBalance: { raw: d.vault.ethRaw, decimals: 18, symbol: 'ETH' },
        walletBalance: state === 'demo' ? undefined : { raw: d.wallet.ethRaw, decimals: 18, symbol: 'ETH' },
        pending: d.pending ? [{ id: 'dep1', kind: 'deposit', amountRaw: d.pending.amountRaw, stage: 'submitted' }] : [],
        findings: d.risk ? [{ id: 'f1', severity: 'warning', targetSide: 'wallet', label: d.risk.title, destinationId: 'security' }] : [],
        destinations: DESTINATIONS,
        ...(d.final ? { finalBlock: d.final.block } : {}),
      };
      const nowMap: Record<DemoState['scenario'], [string, string]> = {
        demo: ['DEMO', 'Demo mode. These are made-up numbers, not real money. No wallet is connected.'],
        pending: ['NOW', 'Your deposit was sent and is waiting to confirm. Your vault balance will update once it does.'],
        final: ['CONFIRMED', `Your deposit is confirmed (block ${d.final?.block.toLocaleString('en-US') ?? ''}). Your vault balance now includes it.`],
        risk: ['①', `${d.risk?.title ?? ''}. ${d.risk?.detail ?? ''}`],
      };
      const primary: PrimaryAction =
        scenario === 'pending'
          ? { label: 'Check deposit', hint: 'You can close the app. We pick up where we left off when you come back.', route: '/activity', tone: 'secondary', dashed: true }
          : scenario === 'risk'
            ? { label: 'See the problem ①', hint: 'What we found and what you can do about it.', route: '/risk?id=f1', tone: 'signal' }
            : scenario === 'final'
              ? { label: 'View receipt', hint: 'Proof that your deposit went through.', route: '/activity', tone: 'secondary' }
              : { label: 'Try protecting money', hint: 'A practice run with made-up demo numbers.', route: '/vault/protect', tone: 'primary' };
      return {
        input,
        title: d.vault.label,
        subtitle: scenario === 'pending' ? 'DEPOSIT WAITING TO CONFIRM' : scenario === 'final' ? 'DEPOSIT CONFIRMED' : scenario === 'risk' ? 'SOMETHING NEEDS A LOOK' : 'DEMO MODE',
        nowWord: nowMap[scenario][0],
        nowText: nowMap[scenario][1],
        demo: d,
        vaultRow: { value: fmt(d.vault.ethRaw), unit: 'ETH', sub: `${fmt(d.vault.usdcRaw, 6, 2)} USDC`, state: 'known' },
        walletRow: state === 'demo' ? { value: 'Not connected', unit: '', state: 'disconnected' } : { value: fmt(d.wallet.ethRaw), unit: 'ETH', sub: `${fmt(d.wallet.usdcRaw, 6, 2)} USDC`, state: 'known' },
        primary,
        proof: d.pending
          ? [
              { label: 'Stage', value: `Submitted · ${d.pending.stage}` },
              { label: 'Transaction', value: d.pending.tx },
              { label: 'Block', value: 'Not confirmed yet' },
              { label: 'Finality source', value: 'finalized tag (Arbitrum Orbit)' },
              { label: 'Freshness', value: 'Demo data, not real' },
            ]
          : d.final
            ? [
                { label: 'Stage', value: 'Confirmed' },
                { label: 'Transaction', value: d.final.tx },
                { label: 'Block', value: d.final.block.toLocaleString('en-US') },
                { label: 'Finality source', value: 'finalized tag (Arbitrum Orbit)' },
                { label: 'Freshness', value: 'Demo data, not real' },
              ]
            : [
                { label: 'Stage', value: 'Nothing in progress' },
                { label: 'Source', value: 'Demo data, kept apart from real data' },
              ],
        ...(d.pending ? { pendingHatched: `+${fmt(d.pending.amountRaw)} WAITING` } : {}),
      };
    }

    if (mode === 'watch' && watched) {
      const short = `${watched.address.slice(0, 6)}…${watched.address.slice(-4)}`;
      const ok = balance.status === 'ok' ? balance.data : null;
      const age = balance.status === 'ok' ? Math.max(0, now - balance.at) : 0;
      const stale = !!ok && age > STALE_AFTER_MS;
      const state: CoreState = balance.status === 'error' ? 'stale' : stale ? 'stale' : 'no-vault';
      const input: CoreInput = {
        state,
        vaultName: 'No vault',
        vaultBalance: undefined,
        walletBalance: ok ? { raw: ok.raw, decimals: 18, symbol: 'ETH' } : { unknown: true, symbol: 'ETH' },
        pending: [],
        findings: [],
        destinations: DESTINATIONS,
        staleSeconds: Math.floor(age / 1000),
      };
      const freshness = ok ? `Block ${ok.blockNumber.toLocaleString('en-US')} · ${ok.provider} · ${Math.floor(age / 1000)} s ago` : balance.status === 'error' ? `Couldn\'t load: ${balance.error}` : 'Loading…';
      return {
        input,
        title: own ? `Your wallet ${short}` : `Watching ${short}`,
        subtitle: own ? 'YOUR WALLET ON THIS PHONE' : 'VIEW ONLY · CAN\'T SEND',
        nowWord: balance.status === 'error' || stale ? 'OUT OF DATE' : 'NOW',
        nowText:
          balance.status === 'error'
            ? 'We couldn\'t load the balance, so we show nothing instead of guessing. Pull down to try again.'
            : own
              ? 'Your wallet on this phone, read live from Robinhood Chain. Sends, swaps and approvals are checked and signed here. Quantum vaults are live on the Omega website; a phone linked to a vault approves its withdrawals, devices and recovery here, and creating one from the phone comes later.'
              : 'You are looking at a public address on Robinhood Chain. You can see it but not send from it.',
        demo: null,
        vaultRow: { value: 'None', unit: '', sub: 'No vault yet', state: 'none' },
        walletRow: ok ? { value: fmt(ok.raw), unit: 'ETH', sub: 'Normal wallet · not protected', state: 'known' } : { value: 'Unknown', unit: 'ETH', sub: balance.status === 'loading' ? 'Loading…' : 'Couldn\'t load', state: 'unknown' },
        primary: hasDeviceKey
          ? { label: 'Check vault setup', hint: 'Your key is saved on this phone. Creating the vault from the phone is coming soon; vaults are live on the Omega website.', route: '/vault/create', tone: 'secondary' }
          : { label: 'Create a vault key', hint: 'Makes a new key on this phone. Nothing leaves the phone.', route: '/vault/create', tone: 'primary' },
        freshness,
        proof: ok
          ? [
              { label: 'Source', value: `eth_getBalance @ block ${ok.blockNumber.toString()}` },
              { label: 'Provider', value: ok.provider },
              { label: 'Observed', value: new Date(ok.observedAt).toISOString().slice(11, 19) + ' UTC' },
              { label: 'Vault', value: 'None yet' },
            ]
          : [{ label: 'Source', value: 'Nothing loaded yet' }],
      };
    }

    const input: CoreInput = { state: 'disconnected', pending: [], findings: [], destinations: DESTINATIONS, vaultName: 'Omega Core' };
    return {
      input,
      title: 'No account',
      subtitle: 'NOT CONNECTED',
      nowWord: 'NOW',
      nowText: 'Nothing is connected yet. Try the demo, look up any address, or create a key on this phone.',
      demo: null,
      vaultRow: { value: hasDeviceKey ? 'Key only' : 'None', unit: '', sub: hasDeviceKey ? 'Key saved on this phone · no vault yet' : 'No vault', state: 'none' },
      walletRow: { value: 'Not connected', unit: '', state: 'disconnected' },
      primary: { label: 'Get started', hint: 'Look up an address, or try the demo.', route: '/connect', tone: 'primary' },
      proof: [{ label: 'Source', value: 'Nothing loaded' }],
    };
  }, [mode, scenario, watched, balance, hasDeviceKey, now, own]);
}
