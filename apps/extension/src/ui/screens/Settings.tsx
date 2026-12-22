import { useState } from 'react';
import { Address, Button, Row, RuledList, Toggle } from '@omega/design';
import { BASE_MAINNET, CHAINS, SUPPORT_MATRIX_VERSION, getReadableChain } from '@omega/chain';
import { networkChoices, networkShort } from '../lib/networks.ts';
import { BASE_CHAIN_ID, isNextChain, rpcUrlFor } from '../../shared/baseNetwork.ts';
import { useApp, useLive } from '../lib/state.tsx';
import { send } from '../lib/client.ts';
import { Note, ScreenHeader, Section, age, useNav } from '../parts.tsx';
import { WatchForm } from './Onboarding.tsx';
import { lockAll } from '../App.tsx';

export function Settings() {
  const { snap } = useApp();
  const nav = useNav();
  const s = snap!;
  const set = (p: Record<string, unknown>) => void send('settings.update', p);
  const id = chrome.runtime.id;
  return (
    <div className="x-screen">
      <ScreenHeader title="Settings" />
      <Section title="Security">
        <RuledList dense>
          <Row label="Wallet" value={s.wallet ? `${s.wallet.accounts.length} account${s.wallet.accounts.length === 1 ? '' : 's'} · ${s.wallet.locked ? 'locked' : 'unlocked'}` : 'None'} data={false} end={<Button variant="quiet" size="sm" onClick={() => nav.go('wallet')}>Open</Button>} />
          <Row label="Device key" value={s.vault ? `${s.vault.label} · ${s.lock === 'unlocked' ? 'unlocked' : 'locked'}` : 'None'} data={false} end={<Button variant="quiet" size="sm" onClick={() => nav.go('vault')}>Open</Button>} />
          <Row label="Lock" value={s.lock === 'unlocked' || (s.wallet && !s.wallet.locked) ? 'Unlocked' : 'Locked'} data={false} end={<Button variant="outline" size="sm" disabled={s.lock !== 'unlocked' && !(s.wallet && !s.wallet.locked)} onClick={() => void lockAll()}>Lock now</Button>} />
          <Row
            label="Auto-lock"
            value={
              <span className="x-segs" role="radiogroup" aria-label="Auto-lock after">
                {([1, 2, 5] as const).map((m) => (
                  <button key={m} type="button" role="radio" aria-checked={s.settings.idleLockMinutes === m} className="x-seg" onClick={() => set({ idleLockMinutes: m })}>
                    {m} min
                  </button>
                ))}
              </span>
            }
            hint="Time away before Omega locks your wallet and device key. It always locks after 30 min, and when you close the browser."
          />
          <Row label="Backup" value={s.recovery.verifiedAt ? `Checked ${age(s.recovery.verifiedAt)}` : s.recovery.recoveryKeyHash ? 'Saved, not checked yet' : 'Not saved yet'} data={false} end={<Button variant="quiet" size="sm" onClick={() => nav.full('recovery')}>Open</Button>} />
          <Row label="Fingerprint / face unlock" value="Browser extensions can't use it on this computer" data={false} unknown />
          <Row label="Websites allowed" value={`${s.grants.length}`} end={<Button variant="quiet" size="sm" onClick={() => nav.full('sites')}>Manage</Button>} />
        </RuledList>
      </Section>
      <Section title="Account">
        <RuledList dense>
          <Row label="Your address" value={s.profile.watch ? <Address address={s.profile.watch.address} copy /> : 'Not added'} end={<Button variant="quiet" size="sm" onClick={() => nav.go('watch')}>{s.profile.watch ? 'Change' : 'Add'}</Button>} />
          <Row label="Demo mode" value={<Toggle label="Show demo data (made-up numbers)" checked={s.profile.demo} onChange={(on) => void send('demo.set', { enabled: on })} />} data={false} />
        </RuledList>
      </Section>
      <Section title="Appearance">
        <div className="g-card" style={{ padding: 12 }}>
          <span className="g-seg" role="radiogroup" aria-label="Theme" data-testid="theme-seg">
            {([['paper', 'Light'], ['graphite', 'Dark'], ['system', 'Automatic']] as const).map(([t, l]) => (
              <button key={t} type="button" role="radio" aria-checked={s.settings.theme === t} className="g-seg__b" onClick={() => set({ theme: t })}>
                {l}
              </button>
            ))}
          </span>
          <p className="x-fine" style={{ margin: '8px 4px 0' }}>Automatic follows your computer's light or dark setting.</p>
        </div>
        <RuledList dense>
          <Row label="Motion" value={<Toggle label="Reduce motion" description="Also follows your system setting." checked={s.settings.motion === 'reduced'} onChange={(on) => set({ motion: on ? 'reduced' : 'system' })} />} data={false} />
          <Row label="Sound" value={<Toggle label="Play a tick when a transaction is confirmed" description="Off by default. Never plays before it is confirmed." checked={s.settings.sound} onChange={(on) => set({ sound: on })} />} data={false} />
          <Row label="Notifications" value="Off. Omega does not ask for the notifications permission." data={false} />
        </RuledList>
      </Section>
      <Section title="Privacy">
        <RuledList dense>
          <Row label="Analytics" value="None. No telemetry is collected or sent." data={false} />
          <Row label="Network server" value={networkChoices().some((id) => isNextChain(id)) ? 'The Robinhood Chain servers and the servers (RPC) of the other networks you can choose see your addresses and your IP address.' : networkChoices().includes(BASE_CHAIN_ID) ? 'The Robinhood Chain and Base servers (RPC) we ask for data see your addresses and your IP address.' : 'The public Robinhood Chain server (RPC) we ask for data sees your addresses and your IP address.'} data={false} />
          <Row label="Your keys" value="Encrypted with your password on this computer. Never sent anywhere." data={false} />
          <Row label="Saved on this device" value="Settings, your address, your locked device key, transaction status, allowed websites and a local history." data={false} />
        </RuledList>
      </Section>
      <Section title="Network">
        <span className="g-seg" role="radiogroup" aria-label="Network">
          {networkChoices().map((id) => (
            <button key={id} type="button" role="radio" aria-checked={s.profile.chainId === id} className="g-seg__b" onClick={() => void send('chain.select', { chainId: id })}>
              {networkShort(id)}
            </button>
          ))}
        </span>
      </Section>
      <Section title="Chains">
        <RuledList dense>
          {[...CHAINS.filter((c) => c.id !== 31337), ...(networkChoices().includes(BASE_CHAIN_ID) ? [BASE_MAINNET] : []), ...networkChoices().filter((id) => isNextChain(id)).map((id) => getReadableChain(id)!).filter(Boolean)].map((c) => (
            <Row key={c.id} label={c.name} value={(() => { const u = c.id === BASE_CHAIN_ID ? rpcUrlFor(c.id, typeof __OMEGA_BUILD__ !== 'undefined' ? __OMEGA_BUILD__ : {}) : c.rpcUrls[0]; return u ? new URL(u).host : 'n/a'; })()} hint={`Chain ${c.id} · data server (API) Omega asks for balances and prices`} />
          ))}
          <Row label="Version" value={`Network list v${SUPPORT_MATRIX_VERSION}`} />
        </RuledList>
      </Section>
      <Section title="About this build">
        <RuledList dense>
          <Row label="Version" value={`${s.version} · ${s.flavour}`} />
          <Row label="Extension ID" value={id} hint="Compare it with the ID on omegavault.tech. A copy with a different ID is not ours." />
          <Row label="Build" value={`${__OMEGA_BUILD__.commit} · ${__OMEGA_BUILD__.builtAt}`} />
        </RuledList>
        <div className="x-actions x-actions--row">
          <Button variant="outline" size="sm" onClick={() => nav.full('diagnostics')}>
            Diagnostics
          </Button>
          <Button variant="quiet" size="sm" onClick={() => nav.go('missions')}>
            Missions
          </Button>
        </div>
      </Section>
    </div>
  );
}

export function Diagnostics() {
  const [d] = useLive('diag', () => send('diagnostics.preview'));
  const [saved, setSaved] = useState(false);
  const text = d.status === 'ok' ? JSON.stringify(d.data, null, 2) : '';
  const download = () => {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `omega-diagnostics-${new Date().toISOString().slice(0, 19).replace(/:/g, '')}.json`;
    a.click();
    URL.revokeObjectURL(url);
    setSaved(true);
  };
  return (
    <div className="x-screen">
      <ScreenHeader title="Diagnostics" kicker="For support · private details removed" />
      <p className="x-lede">This is exactly what the file contains. Addresses are partly hidden. Keys, passphrases, session data, transaction data and website requests are left out. Nothing is sent: you decide whether to share the file.</p>
      {d.status === 'ok' ? <pre className="x-pre" tabIndex={0} aria-label="Diagnostics preview">{text}</pre> : <p className="x-loading">Preparing…</p>}
      <div className="x-actions x-actions--row">
        <Button variant="ink" onClick={download} disabled={!text}>
          Save file
        </Button>
        {saved ? <span className="x-fine">Saved to your downloads.</span> : null}
      </div>
    </div>
  );
}

export function Watch() {
  const nav = useNav();
  const { snap } = useApp();
  return (
    <div className="x-screen">
      <ScreenHeader title="Your address" kicker="View only" />
      <WatchForm onDone={() => nav.go('home')} />
      {snap?.profile.watch ? (
        <div className="x-actions">
          <Button variant="quiet" onClick={() => void send('watch.clear').then(() => nav.go('home'))}>
            Stop watching {snap.profile.watch.address.slice(0, 6)}…
          </Button>
        </div>
      ) : null}
      <Note>Watching only looks. To send from Omega, create or import a wallet (More → Wallet). You can also sign any action on the Omega website with the wallet you already use.</Note>
    </div>
  );
}
