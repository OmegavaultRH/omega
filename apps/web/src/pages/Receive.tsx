import { Address, QR } from '@omega/design';
import { PageHeader, Section, Link, Note, FeatureStamp } from '../app/ui.tsx';
import { useView } from '../app/hooks.ts';
import { ENV_INFO } from '../state/settings.ts';
import { Icon } from '../glass/icons.tsx';
import { ConnectWalletPrompt } from '../components/ConnectWalletPrompt.tsx';

const NET_NAME: Record<number, string> = { 4663: 'Robinhood Chain', 46630: 'Robinhood Chain Testnet', 31337: 'the local test network' };

/** Receive: the account's public address as text and QR, the network it belongs to. */
export default function Receive() {
  const v = useView();
  const net = NET_NAME[v.chainId] ?? `chain ${v.chainId}`;
  return (
    <div className="w-page">
      <PageHeader
        kicker={`Move · ${ENV_INFO[v.env].short}`}
        title="Receive"
        lede={`Share your address or QR code. Only send on ${net}.`}
      />
      {!v.account ? (
        <ConnectWalletPrompt />
      ) : (
        <Section n="01" title="Your address" aside={v.accountSource === 'watched' ? <span className="om-micro">Viewing only</span> : undefined}>
          <div className="g-receive">
            <div className="g-receive__qr">
              <QR value={v.account} caption={`${net} · chain ${v.chainId}`} size={208} />
            </div>
            <div className="g-receive__info w-stack">
              <p className="g-receive__k">Address</p>
              <Address address={v.account} full label="Your address" />
              {v.accountSource === 'watched' ? (
                <Note k="View only" tone="warn">
                  You’re watching this address. Share it only if it is yours.
                </Note>
              ) : null}
            </div>
          </div>
        </Section>
      )}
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
    </div>
  );
}
