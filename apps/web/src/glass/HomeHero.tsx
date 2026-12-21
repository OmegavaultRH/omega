/**
 * Home hero: the balance you can act on, the account, quick actions and the live network, in one glass slab.
 * Reads the same queries the Overview page uses (no extra requests). Real numbers only: unknown stays unknown.
 */
import { Pulse } from '@omega/design/glass';
import { useSettings, useView } from '../app/hooks.ts';
import { Link } from '../app/ui.tsx';
import { useVaultRecords, useVaultState, useWalletHoldings } from '../data/hooks.ts';
import { fmtRaw } from '../flows/overview.ts';
import { Avatar } from './Avatar.tsx';
import { usePendingCount } from './ShellParts.tsx';
import { ENV_INFO, updateSettings } from '../state/settings.ts';
import { multichainOffered } from '../components/Networks.tsx';
import { useChainPulse } from './chainPulse.ts';
import { Icon, type IconName } from './icons.tsx';
import { AssetIcon } from '../components/TokenPicture.tsx';

const ACTIONS: readonly { to: string; label: string; icon: IconName }[] = [
  { to: '/send', label: 'Send', icon: 'send' },
  { to: '/receive', label: 'Receive', icon: 'receive' },
  { to: '/swap', label: 'Swap', icon: 'swap' },
  { to: '/bridge', label: 'Bridge', icon: 'bridge' },
  { to: '/vaults', label: 'Protect', icon: 'vault' },
];

function Amount({ raw, decimals = 18 }: { raw: bigint; decimals?: number }) {
  const s = fmtRaw(raw, decimals, 6);
  const [i, d] = s.split('.');
  return (
    <>
      {Number(i).toLocaleString('en-US')}
      {d ? <span className="g-dec">.{d}</span> : null}
    </>
  );
}

export function HomeHero() {
  const v = useView();
  const s = useSettings();
  const holdings = useWalletHoldings(v.chainId, v.account);
  const vaults = useVaultRecords(v.chainId).filter((x) => x.address);
  const vstate = useVaultState(vaults[0]);
  const pulse = useChainPulse();
  const pending = usePendingCount();
  const native = holdings.data?.find((h) => h.assetId.endsWith(':native'));
  const vaultBal = vstate.data?.balance;
  const total = native ? native.raw + (vaultBal ?? 0n) : undefined;
  const sym = v.chainId === 31337 ? 'ETH (devnet)' : 'ETH';
  return (
    <section className="g-hero g-card g-card--hero g-sheen" aria-label="Your balance">
      <div className="g-hero__main">
        <div className="g-hero__who">
          {v.account ? (
            <>
              <span className="g-hero__avatar">
                <Avatar address={v.account} size={28} />
              </span>
              <span className="g-hero__acct">{s.revealAddresses ? v.account : `${v.account.slice(0, 6)}…${v.account.slice(-4)}`}</span>
              {v.accountSource === 'watched' ? (
                <>
                  <span className="g-hero__src">View only</span>
                  <button type="button" className="om-btn om-btn--quiet om-btn--sm g-hero__stop" onClick={() => updateSettings({ watched: null })}>
                    Stop viewing
                  </button>
                </>
              ) : (
                <span className="g-hero__src g-hero__src--on">
                  <Pulse tone="good" />
                  Connected
                </span>
              )}
            </>
          ) : (
            <span className="g-hero__src g-hero__src--off">
              <span className="g-pulse g-pulse--bad" aria-hidden="true" />
              Not connected
            </span>
          )}
        </div>
        <p className="g-micro g-hero__k">{vaultBal !== undefined ? 'Wallet + vault' : 'In your wallet'} · {multichainOffered() && v.env === 'mainnet' ? 'Robinhood Chain' : ENV_INFO[v.env].short}</p>
        <p className="g-hero-num g-hero__num" aria-live="off">
          {total !== undefined ? <Amount raw={total} /> : v.account ? (holdings.status === 'error' ? 'Unknown' : '…') : '…'}
          <small className="g-hero__unit">
            {v.chainId === 4663 ? <AssetIcon asset={{ chainId: 4663, address: 'native', symbol: 'ETH' }} size={26} className="g-hero__tok" /> : null}
            {sym}
          </small>
        </p>
        <p className="g-hero__split">
          {native ? (
            <span>
              Wallet <b className="g-num">{fmtRaw(native.raw, 18, 6)}</b>
            </span>
          ) : null}
          {vaults.length ? (
            <span>
              Vault <b className="g-num">{vaultBal !== undefined ? fmtRaw(vaultBal, 18, 6) : 'unknown'}</b>
            </span>
          ) : null}
        </p>
      </div>
      <nav className="g-hero__acts" aria-label="Quick actions">
        {ACTIONS.map((a) => (
          <Link key={a.to} to={a.to} className="g-qa g-press">
            <span className="g-qa__ic">
              <Icon name={a.icon} size={21} />
            </span>
            <span className="g-qa__l">{a.label}</span>
          </Link>
        ))}
      </nav>
      {pulse.status === 'error' || pending ? (
        <div className="g-hero__chain" aria-label="Network status">
          {pulse.status === 'error' ? (
            <span className="g-hero__net is-error">
              <span className="g-hero__off" />
              Network not answering
            </span>
          ) : null}
          {pending ? <span className="g-data">{pending} waiting to confirm</span> : null}
        </div>
      ) : null}
    </section>
  );
}
