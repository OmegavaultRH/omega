import { useState } from 'react';
import { Address, QR } from '@omega/design';
import { BASE, ARBITRUM, OPTIMISM, ETHEREUM } from '@omega/domain';
import { PageHeader, Section, Link, Note, FeatureStamp } from '../app/ui.tsx';
import { useView } from '../app/hooks.ts';
import { ENV_INFO } from '../state/settings.ts';
import { Icon } from '../glass/icons.tsx';
import { ConnectWalletPrompt } from '../components/ConnectWalletPrompt.tsx';
import { NetworkSwitch, useNetworkView } from '../components/Networks.tsx';
import { VIEW_NETWORK, isRemoteView, remoteViews, type RemoteView } from '../flows/multichain.ts';
import { baseVaultsOpen } from '../flows/writeGate.ts';

const NET_NAME: Record<number, string> = { 4663: 'Robinhood Chain', 46630: 'Robinhood Chain Testnet', 31337: 'the local test network', 8453: BASE.name, 42161: ARBITRUM.name, 10: OPTIMISM.name, 1: ETHEREUM.name };

/** Receive: the account's public address as text and QR, and the exact network it is shown for. */
export default function Receive() {
  const v = useView();
  const saved = useNetworkView();
  const [pick, setPick] = useState<'robinhood' | RemoteView>(isRemoteView(saved) ? saved : 'robinhood');
  const remote = pick === 'robinhood' ? undefined : VIEW_NETWORK[pick];
  const chainId = remote ? remote.chainId : v.chainId;
  const net = NET_NAME[chainId] ?? `chain ${chainId}`;
  return (
    <div className="w-page">
      <PageHeader kicker={`Move · ${remote ? remote.name : ENV_INFO[v.env].short}`} title="Receive" lede={`Share your address or QR code. Only send on ${net}.`} />
      <NetworkSwitch views={['robinhood', ...remoteViews()]} value={pick} onChange={(x) => setPick(isRemoteView(x) ? x : 'robinhood')} label="Network to receive on" />
      {!v.account ? (
        <ConnectWalletPrompt />
      ) : (
        <Section n="01" title={`Your address on ${net}`} aside={v.accountSource === 'watched' ? <span className="om-micro">Viewing only</span> : undefined}>
          <div className="g-receive" data-testid="receive-card" data-chain={chainId}>
            <div className="g-receive__qr">
              <QR value={v.account} caption={`${net} · chain ${chainId}`} size={208} />
            </div>
            <div className="g-receive__info w-stack">
              <p className="g-receive__k">Address</p>
              <Address address={v.account} full label="Your address" />
              {pick === 'base' ? (
                <>
                  <Note k="Network" tone="warn" testId="receive-base-warning">
                    Ask the sender to choose Base (chain 8453). ETH and tokens sent on another network arrive on that network, not on Base. Your address looks the same on many networks, but that doesn’t mean an exchange or app supports Base: check before you withdraw to it.
                  </Note>
                  <Note k="On Base">{baseVaultsOpen() ? 'Omega shows your Base balances, and you can send, swap and keep a quantum-resistant vault on Base. Privacy and $OMEGA are on Robinhood Chain only.' : 'Omega shows your Base balances, and you can send and swap on Base. Vaults, privacy and $OMEGA are on Robinhood Chain only.'}</Note>
                </>
              ) : remote ? (
                <>
                  <Note k="Network" tone="warn" testId={`receive-${pick}-warning`}>
                    Ask the sender to choose {remote.name} (chain {remote.chainId}). ETH and tokens sent on another network arrive on that network, not on {remote.name}. Your address looks the same on many networks, but that doesn’t mean an exchange or app supports {remote.name}: check before you withdraw to it.
                  </Note>
                  <Note k={`On ${remote.short}`}>Omega shows your {remote.name} balances, read-only. Sending, swapping, vaults, privacy and $OMEGA are not offered on {remote.name}.</Note>
                </>
              ) : null}
              {v.accountSource === 'watched' ? (
                <Note k="View only" tone="warn">
                  You’re watching this address. Share it only if it is yours.
                </Note>
              ) : null}
            </div>
          </div>
        </Section>
      )}
      {remote ? null : (
        <Section n="02" title="Other ways to receive">
          <div className="g-options">
            <Link to="/vaults" className="g-option">
              <span className="g-option__ic">
                <Icon name="vault" size={22} />
              </span>
              <span className="g-option__t">
                <b>Into your vault</b>
                <small>Quantum-resistant. Only your device key moves it.</small>
              </span>
              <FeatureStamp id="pq-vault" />
            </Link>
          </div>
        </Section>
      )}
    </div>
  );
}
