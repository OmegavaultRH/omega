import { BASE, PRIVACY_ADDON_LIVE } from '@omega/domain';
import { useState } from 'react';
import { Button, Row, RuledList, Stamp } from '@omega/design';
import { PageHeader, Section, FeatureStatus, StateWord, Note, shortHex } from '../app/ui.tsx';
import { inspectBackup, OXBOW_GATES, POOLS, VISIBILITY, type BackupInspection, type Visibility } from '../flows/privacy.ts';
import { useView } from '../app/hooks.ts';
import { ShieldedSections, usePrivacyNet } from './PrivacyShielded.tsx';
import { StealthSection } from './PrivacyStealth.tsx';
import { NetworkSwitch, multichainOffered, useNetworkView } from '../components/Networks.tsx';
import { VIEW_NETWORK, basePrivacyOffered, isRemoteView, remotePrivacyOffered, webCell, type NetworkView, type RemoteView } from '../flows/multichain.ts';

const CELL: Record<Visibility, string> = {
  public: 'Everyone sees',
  hidden: 'Nobody sees',
  depends: 'It depends',
};

export default function Privacy() {
  const [result, setResult] = useState<BackupInspection | null>(null);
  const [name, setName] = useState('');
  const [reveal, setReveal] = useState(false);
  const v = useView();
  const saved = useNetworkView();
  // Base privacy pools have their own relayer; they are offered where this build has it (flows/multichain.ts). So do
  // the next networks' pools (Arbitrum One, OP Mainnet, Ethereum), once deployed and with their own relayer.
  const baseOn = basePrivacyOffered();
  const nextOn = (Object.keys(VIEW_NETWORK) as RemoteView[]).filter((x) => x !== 'base' && remotePrivacyOffered(VIEW_NETWORK[x].chainId));
  const views: NetworkView[] = ['robinhood', 'base', ...nextOn];
  const [pick, setPick] = useState<NetworkView>(() => (saved === 'base' && baseOn ? 'base' : nextOn.includes(saved as RemoteView) ? saved : 'robinhood'));
  const onBase = pick === 'base';
  const nextNet = isRemoteView(pick) && pick !== 'base' && nextOn.includes(pick) ? VIEW_NETWORK[pick] : null;
  const net = usePrivacyNet(onBase && baseOn ? BASE.chainId : nextNet ? nextNet.chainId : v.chainId);
  const elsewhere = [...(baseOn ? ['Base'] : []), ...nextOn.map((x) => VIEW_NETWORK[x].name)];
  return (
    <div className="w-page">
      <PageHeader
        kicker="Protect · 03"
        title="Privacy"
        stamps={
          <>
            <FeatureStatus ids={['privacy-pools', 'quantum-privacy-pools', 'shielded-swaps', 'private-sends', 'stealth-addresses']} what={PRIVACY_ADDON_LIVE ? { Live: 'stealth addresses and privacy pools' } : { Live: 'stealth addresses', 'Coming soon': 'privacy pools' }} />
          </>
        }
        lede={PRIVACY_ADDON_LIVE ? `Private addresses and privacy pools work today on Robinhood Chain${elsewhere.length ? `, and privacy pools on ${elsewhere.join(', ')}` : ''}.` : 'Private addresses work today. Privacy pools are coming soon.'}
      />
      {multichainOffered() ? <NetworkSwitch views={views} value={pick} onChange={(x) => setPick(views.includes(x) ? x : 'robinhood')} label="Network for privacy" /> : null}
      {onBase && !baseOn ? (
        <div className="w-stack" data-testid="privacy-base-closed">
          <Note k="Not on Base yet" tone="warn">
            {webCell(BASE, 'private_spend').reason}
          </Note>
        </div>
      ) : onBase && net ? (
        <div data-testid="privacy-base">
          <Note k="Base">Privacy pools on Base hold ETH and USDC. They are separate from the Robinhood Chain pools: notes, receive codes and the relayer are per network. Private addresses stay on Robinhood Chain.</Note>
          <ShieldedSections net={net} />
        </div>
      ) : nextNet && net ? (
        <div data-testid={`privacy-${pick}`}>
          <Note k={nextNet.name}>Privacy pools on {nextNet.name} hold ETH and USDC. They are separate from the Robinhood Chain pools: notes, receive codes and the relayer are per network. Private addresses stay on Robinhood Chain.</Note>
          <ShieldedSections net={net} />
        </div>
      ) : net ? (
        <>
          {/* Live first (private addresses), then the privacy pools that open later. */}
          <StealthSection net={net} />
          <ShieldedSections net={net} />
        </>
      ) : (
        <p className="w-fresh">Loading the privacy pools…</p>
      )}
      <details className="g-fold">
        <summary>How private is it?</summary>
        <p className="w-plain-lede">
          Think of a privacy pool as a big shared box. Lots of people put money in. Later you take yours out to a new
          address. Everyone can see money going in and money coming out, but nobody can tell which one was yours.
        </p>
        <ol className="w-plain-steps">
          <li><span className="om-micro">Step 1</span><b>Put money in</b><span>From your normal wallet. This part is public, like any payment.</span></li>
          <li><span className="om-micro">Step 2</span><b>Wait a bit</b><span>The more people use the pool, and the longer you wait, the harder you are to spot.</span></li>
          <li><span className="om-micro">Step 3</span><b>Take it out somewhere new</b><span>To a fresh address, or straight into a swap or a payment. Others can’t tell which deposit it came from.</span></li>
        </ol>
        <div className="w-plain-cols">
          <div className="w-plain-col">
            <h3>Nobody can see</h3>
            <ul>
              <li>Which deposit was yours when you take money out</li>
              <li>That your new address belongs to you</li>
            </ul>
          </div>
          <div className="w-plain-col w-plain-col--seen">
            <h3>Everyone can still see</h3>
            <ul>
              <li><b>How much</b> goes in and out. Tip: use round amounts like 0.1 ETH.</li>
              <li><b>When</b> it happens. Tip: don&rsquo;t take money out right after putting it in.</li>
              <li><b>The address</b> that put money in.</li>
            </ul>
          </div>
        </div>
        <p className="w-plain-note">Good to know: the services your app talks to can see your internet address (IP). Use a VPN if that matters to you.{PRIVACY_ADDON_LIVE ? '' : ' Privacy pools are not open for real money yet.'}</p>
        <details className="w-plain-details">
          <summary>Details for experts: what each action reveals</summary>
          <div className="w-table-wrap">
            <table className="w-table">
              <thead>
                <tr>
                  <th>What</th>
                  <th>Pool deposit</th>
                  <th>Pool withdrawal</th>
                  <th>Public swap</th>
                  <th>Official bridge</th>
                  <th>Why</th>
                </tr>
              </thead>
              <tbody>
                {VISIBILITY.map((r) => (
                  <tr key={r.field}>
                    <td>
                      <b>{r.field}</b>
                    </td>
                    {(['deposit', 'withdraw', 'swap', 'bridge'] as const).map((k) => (
                      <td key={k}>{CELL[r[k]]}</td>
                    ))}
                    <td className="w-fresh">{r.note}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      </details>
      <details className="g-fold">
        <summary>Pools and backup files</summary>
      <div className="w-split">
        <Section n="02" title="Which pools exist">
          <RuledList>
            {POOLS.map((p) => (
              <Row key={p.name} label={p.where} value={<b>{p.name}</b>} data={false} hint={<span className="w-fresh"> {p.detail}</span>} end={<StateWord label={p.status} {...(p.name.startsWith('0xbow') ? { detail: '0xbow gates' } : {})} />} />
            ))}
          </RuledList>
          <details className="w-plain-details" style={{ marginTop: 16 }}>
          <summary>Details for experts: what must happen before we connect to 0xbow Privacy Pools (ADR-002 §6)</summary>
          <ol className="w-steps">
            {OXBOW_GATES.map((g) => (
              <li key={g.id} className="w-step is-todo">
                <span className="w-step__n">{g.id}</span>
                <div>
                  <p className="w-step__d">{g.gate}</p>
                  <Stamp kind="unknown" size="sm" detail="open" />
                </div>
              </li>
            ))}
          </ol>
          </details>
        </Section>
        <Section n="03" title="Check a backup file">
          <div className="w-stack">
            <p className="w-fresh">Pick a backup of your private money to see what’s in it. The file is opened only in this browser, and secret parts are never shown, we only tell you whether they are there. (Secret parts: nullifier, secret, keys.)</p>
            <input
              type="file"
              accept=".json,.txt,application/json"
              aria-label="Backup file"
              data-testid="note-file"
              onChange={async (e) => {
                const f = e.target.files?.[0];
                if (!f) return;
                setName(f.name);
                setReveal(false);
                setResult(f.size > 5_000_000 ? { kind: 'unrecognized', detail: 'This file is too big (over 5 MB).' } : inspectBackup(await f.text()));
              }}
            />
            {result ? (
              result.kind === 'plaintext_notes' ? (
                <div className="w-stack" data-testid="note-result">
                  {result.secretsPresent ? <Note k="Warning" tone="warn">{result.warning}</Note> : null}
                  <RuledList dense>
                    <Row label="File" value={name} />
                    <Row label="Entries" value={`${result.count} readable · ${result.invalid} unreadable`} />
                    <Row label="By status" value={Object.entries(result.byStatus).map(([k, n]) => `${k} ${n}`).join(' · ')} />
                    <Row label="Secret parts" value={result.secretsPresent ? 'Present (not shown)' : 'None found'} />
                  </RuledList>
                  <Button variant="quiet" size="sm" onClick={() => setReveal((r) => !r)} aria-expanded={reveal}>
                    {reveal ? 'Hide amounts' : 'Show amounts not yet spent'}
                  </Button>
                  {reveal ? (
                    <table className="w-table">
                      <thead>
                        <tr>
                          <th>Chain</th>
                          <th>Pool</th>
                          <th>Asset</th>
                          <th className="num">Entries</th>
                          <th className="num">Not spent yet (smallest units)</th>
                        </tr>
                      </thead>
                      <tbody>
                        {result.groups.map((g) => (
                          <tr key={`${g.chainId}${g.pool}${g.asset}`}>
                            <td className="data">{g.chainId}</td>
                            <td className="data">{shortHex(g.pool, 4)}</td>
                            <td className="data">{shortHex(g.asset, 4)}</td>
                            <td className="num">{g.notes}</td>
                            <td className="num">{g.unspentRaw.toString()}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : null}
                </div>
              ) : (
                <Note k={result.kind === 'encrypted' ? 'Encrypted' : 'Not recognized'}>{result.detail}</Note>
              )
            ) : null}
          </div>
        </Section>
      </div>
      </details>
    </div>
  );
}
