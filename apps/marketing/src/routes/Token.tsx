import { Link } from '../lib/router.tsx';
import { OmegaAddress } from '../components/OmegaAddress.tsx';
import { OMEGA_TOKEN_TEXT, economicsState, omegaLaunchText, omegaToken } from '../lib/domain.ts';
import { useScrollToHash } from '../lib/useHash.ts';

function Sec({ id, no, title, children }: { id: string; no: string; title: string; children: React.ReactNode }) {
  return (
    <section id={id} className="trust-sec" aria-labelledby={`${id}-h`}>
      <p className="micro muted">{no}</p>
      <h2 id={`${id}-h`} className="title">{title}</h2>
      <div className="trust-body">{children}</div>
    </section>
  );
}

/** $OMEGA: what it is, how to get it (Pons), how to earn (lock on HoodLock), the split, status and risks. */
export default function Token() {
  useScrollToHash();
  const live = !!omegaToken();
  return (
    <div className="trust page page-top token-page">
      <div className="kicker"><span className="micro">Nº 008 · $OMEGA</span><span className="micro muted">{live ? 'Launched on Pons' : 'Not launched yet'} · no payouts yet</span></div>
      <h1 className="display trust-title">$OMEGA</h1>
      <p className="lede">Omega’s token. It has one job: lock it on HoodLock, and each week you share in 50% of Omega’s product fees.</p>

      <Sec id="address" no="O1" title="The official address">
        <OmegaAddress />
        <p className="muted">Names and tickers are not unique on Robinhood Chain. The address is the only thing that cannot be copied. We only publish it here, in the Omega app and on our official channels.</p>
      </Sec>

      <Sec id="get" no="O2" title="How to get it">
        <ol className="token-steps">
          <li>Use a wallet on Robinhood Chain (chain 4663) with some ETH for the purchase and network fees.</li>
          <li>Buy $OMEGA on its page on Pons, the launchpad it launches on, or inside the Omega app (Swap: ETH → $OMEGA, with the full address checked for you).</li>
          <li>Before you confirm, compare the whole token address with the one above.</li>
        </ol>
        <p className="muted">Pons charges a 1% trading fee on every buy and sell. Buying in the Omega app adds Omega’s 0.30% swap fee, shown before you confirm.</p>
      </Sec>

      <Sec id="earn" no="O3" title="How to earn">
        <p><b>{OMEGA_TOKEN_TEXT.earn}</b></p>
        <p>{OMEGA_TOKEN_TEXT.earnDetail} The more you lock and the longer it stays locked during the week, the bigger your share. You lock on HoodLock’s own contract with your own wallet; HoodLock charges a small ETH fee per lock, and nobody can take locked tokens out before the unlock time, not even you.</p>
        <p className="muted">How weekly rewards work: <Link className="textlink" to="/products/rewards">Rewards</Link> · <Link className="textlink" to="/legal/rewards">Rewards disclosure</Link></p>
      </Sec>

      <Sec id="split" no="O4" title="Where Omega’s product fees go">
        <div className="table-wrap">
        <table className="ledger data">
          <caption className="micro">{economicsState().split ? 'Omega product fees · split by contract' : 'Omega product fees · split by contract once the $LOCK buyback starts'}</caption>
          <thead><tr><th>Share</th><th>Goes to</th></tr></thead>
          <tbody>
            <tr><td>50%</td><td>People who lock $OMEGA on HoodLock, every week once rewards start</td></tr>
            <tr><td>40%</td><td>Buys $LOCK (HoodLock’s token) and burns it</td></tr>
            <tr><td>10%</td><td>Team and operations</td></tr>
          </tbody>
        </table>
        </div>
        <p className="muted">The split covers the fees Omega’s products take (swaps, bridges, sends, privacy actions, vaults and HoodLock actions). {economicsState().split ? 'Omega product fees are charged, collected and split on chain today, and the $LOCK buyback and burn is live; the 50% rewards share waits in the reward distributor until weekly rewards start.' : 'Omega product fees are charged and collected on chain today; the 40/50/10 split and the $LOCK buyback start when the buyback is connected (Launching soon).'} Every record will print on the <Link className="textlink" to="/proof">Proof Machine</Link> as it happens.</p>
      </Sec>

      <Sec id="status" no="O5" title="Status today">
        <dl className="rows">
          <div><dt>Token</dt><dd>{omegaLaunchText(OMEGA_TOKEN_TEXT.pending)}</dd></div>
          <div><dt>Payouts</dt><dd>None yet. {OMEGA_TOKEN_TEXT.noEarningsYet}</dd></div>
          <div><dt>Supply</dt><dd>1,000,000,000, 18 decimals. Every Pons launch has the same fixed supply. No one can mint more.</dd></div>
          <div><dt>Contract</dt><dd>A plain token made by Pons: no owner, no mint, no freeze, no transfer tax. Pons locks the trading liquidity permanently.</dd></div>
          <div><dt>Omega contracts</dt><dd>Live on Robinhood Chain. Weekly payouts start once $OMEGA has launched and the rewards plan is signed.</dd></div>
        </dl>
      </Sec>

      <Sec id="risk" no="O6" title="Risks">
        <ul className="token-risks">
          <li>{OMEGA_TOKEN_TEXT.risk}</li>
          <li>Rewards depend on the fees Omega’s products take. If they take little, lockers get little. Past payouts never say anything about future ones.</li>
          <li>Locked tokens cannot be sold or moved until the unlock time, even if the price falls.</li>
          <li>Pons is a third-party launchpad with its own smart-contract risk, and its operators keep some admin powers.</li>
          <li>Copies of $OMEGA will appear. Only the address above is ours.</li>
          <li>This page is not investment advice. Only buy what you can afford to lose. <Link className="textlink" to="/legal/risk">Risk disclosures</Link></li>
        </ul>
      </Sec>
    </div>
  );
}
