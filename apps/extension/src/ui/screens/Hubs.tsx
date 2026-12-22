/**
 * Tab hubs: Pay (send and receive in one place: normal, private address, privacy pool) and More (everything else,
 * grouped like a phone's settings).
 */
import { useState } from 'react';
import { getReadableChain } from '@omega/chain';
import { BASE_CHAIN_ID, isNextChain } from '../../shared/baseNetwork.ts';
import { useApp } from '../lib/state.tsx';
import { Maturity, ScreenHeader, useNav } from '../parts.tsx';
import { Cell, Group, Segmented } from '../kit.tsx';
import { Receive, Send } from './Flows.tsx';
import { PrivacyReceive, PrivacySend } from './PrivacyActions.tsx';

type Dir = 'send' | 'receive';
type SendMode = 'normal' | 'private';
type RecvMode = 'address' | 'private';

export function Pay({ initial = 'send' }: { initial?: Dir }) {
  const { snap } = useApp();
  const s = snap!;
  const [dir, setDir] = useState<Dir>(initial);
  const [sm, setSm] = useState<SendMode>('normal');
  const [rm, setRm] = useState<RecvMode>('address');
  const chain = getReadableChain(s.profile.chainId);
  // Base: plain sends and the normal address only (private sends and receive codes are Robinhood Chain features here).
  const plainOnly = s.profile.chainId === BASE_CHAIN_ID || isNextChain(s.profile.chainId);
  return (
    <div className="x-screen" data-testid="pay">
      <ScreenHeader title={dir === 'send' ? 'Send' : 'Receive'} kicker={`${chain?.name ?? 'Network'} · ${s.profile.chainId}`} />
      <Segmented label="Send or receive" value={dir} onChange={setDir} options={[['send', 'Send'], ['receive', 'Receive']]} testId="pay-dir" />
      <div style={{ height: 10 }} />
      {dir === 'send' ? (
        <>
          {plainOnly ? null : <Segmented label="How to send" value={sm} onChange={setSm} options={[['normal', 'To an address'], ['private', 'Privately']]} testId="pay-send-mode" />}
          <p className="x-fine" style={{ margin: '8px 4px 0' }}>
            {plainOnly || sm === 'normal' ? 'A normal payment. Everyone can see who sent what to whom.' : 'To a private address (st:eth:…) or a receive code. People can see a payment happened, not who got it.'}
          </p>
          {plainOnly || sm === 'normal' ? <Send embedded /> : <PrivacySend />}
        </>
      ) : (
        <>
          {plainOnly ? null : <Segmented label="How to receive" value={rm} onChange={setRm} options={[['address', 'My address'], ['private', 'Privately']]} testId="pay-recv-mode" />}
          <div style={{ height: 12 }} />
          {plainOnly || rm === 'address' ? <Receive embedded /> : <PrivacyReceive compact={false} />}
        </>
      )}
    </div>
  );
}

export function More() {
  const { snap } = useApp();
  const nav = useNav();
  const s = snap!;
  const w = s.wallet;
  const conns = s.connections?.length ?? 0;
  const wc = s.walletConnect;
  return (
    <div className="x-screen" data-testid="more">
      <ScreenHeader title="More" />
      <Group title="Money">
        <Cell icon="bridge" title="Bridge" sub="Move ETH between Ethereum and Robinhood Chain" onClick={() => nav.go('bridge')} testId="more-bridge" />
        <Cell icon="star" title="HoodLock and $OMEGA" sub="Lock tokens, extend, withdraw, rewards" onClick={() => nav.go('proof')} testId="more-hoodlock" />
        <Cell icon="activity" title="Activity" sub={`${s.jobs.length} on this device`} onClick={() => nav.go('activity')} testId="more-activity" />
      </Group>
      <Group title="Wallet">
        <Cell icon="wallet" ink title="Wallet and accounts" sub={w ? `${w.accounts.length} account${w.accounts.length === 1 ? '' : 's'} · ${w.locked ? 'locked' : 'unlocked'}${w.backedUp ? '' : ' · not backed up'}` : 'Create or import a wallet'} onClick={() => nav.go('wallet')} testId="more-wallet" />
        <Cell icon="globe" title="Connected websites" sub={conns ? `${conns} can see your address` : 'Sites you allowed'} onClick={() => nav.go('sites')} testId="more-sites" />
        <Cell icon="link" title="WalletConnect" sub={wc?.available ? (wc.sessions.length ? `${wc.sessions.length} app${wc.sessions.length === 1 ? '' : 's'} connected` : 'Connect an app with a link or QR code') : 'Apps on other devices'} end={wc?.available ? null : <Maturity level="design" />} onClick={() => nav.go('walletconnect')} testId="more-wc" />
        <Cell icon="eye" title="Watch an address" sub={s.profile.watch ? `Watching ${s.profile.watch.address.slice(0, 6)}…${s.profile.watch.address.slice(-4)}` : 'View only'} onClick={() => nav.go('watch')} />
      </Group>
      <Group title="Omega Vault">
        <Cell icon="vault" title="Vault" sub="Money only your devices can move" end={<Maturity feature="pq-vault" />} onClick={() => nav.go('protect')} testId="more-vault" />
        <Cell icon="key" title="Device key" sub={s.lock === 'no_key' ? 'Not created yet' : s.lock === 'unlocked' ? 'Unlocked' : 'Locked'} onClick={() => nav.go('vault')} testId="more-devicekey" />
        <Cell icon="backup" title="Recovery kit" sub={s.recovery.verifiedAt ? 'Saved and checked' : s.recovery.recoveryKeyHash ? 'Saved, not checked yet' : 'Not saved yet'} onClick={() => nav.go('recovery')} />
        <Cell icon="phone" title="Link a device" sub="Link this browser to your vault" end={<Maturity feature="device-authorization" />} onClick={() => nav.go('pair')} />
      </Group>
      <Group title="Safety">
        <Cell icon="shield" title="Security center" sub="Spending permissions, checks, history" onClick={() => nav.go('security')} testId="more-security" />
        <Cell icon="flag" title="Missions" sub="A short checklist to get set up" onClick={() => nav.go('missions')} />
      </Group>
      <Group title="App">
        <Cell icon="settings" title="Settings" sub="Appearance, network, lock timer" onClick={() => nav.go('settings')} testId="more-settings" />
        <Cell icon="doc" title="Diagnostics" sub="A file for support, private details removed" onClick={() => nav.go('diagnostics')} />
      </Group>
      <p className="x-fine" style={{ textAlign: 'center', marginTop: 18 }}>
        OMEGA {s.version}
      </p>
    </div>
  );
}
