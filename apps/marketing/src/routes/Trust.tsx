import { DISCLOSURE_CHANNEL, CONTACT, DOCS_URL, GITHUB_URL } from '../config.ts';
import { OMEGA_CONTRACTS_4663 } from '../content/omegaContracts.ts';
import { Avail } from '../components/Availability.tsx';
import { Link } from '../lib/router.tsx';
import { HoodLockFact } from '../components/HoodLockFact.tsx';
import { LOCKER } from '../content/chain.ts';
import { useScrollToHash } from '../lib/useHash.ts';
import { economicsState, omegaLaunchText } from '../lib/domain.ts';

const EXPLORER = 'https://robinhoodchain.blockscout.com';


function Sec({ id, no, title, children }: { id: string; no: string; title: string; children: React.ReactNode }) {
  return (
    <section id={id} className="trust-sec" aria-labelledby={`${id}-h`}>
      <p className="micro muted">{no}</p>
      <h2 id={`${id}-h`} className="title">{title}</h2>
      <div className="trust-body">{children}</div>
    </section>
  );
}

/** Trust, ecosystem and docs. Addresses and links come only from docs/chain-support-matrix.md. */
export default function Trust() {
  useScrollToHash();
  return (
    <div className="trust page page-top">
      <div className="kicker"><span className="micro">Nº 007 · Trust, ecosystem and docs</span><span className="micro muted">Verified 2026-12-14 · read-only</span></div>
      <h1 className="display trust-title">What is true today.</h1>
      <p className="lede">Non-custodial by design. Post-quantum authorization where it counts. No badges, partners or numbers we cannot show. Each line below says what exists, what does not, and where to check.</p>

      <Sec id="glance" no="T1" title="At a glance">
        <dl className="rows">
          <div><dt>Omega contracts</dt><dd>Live on Robinhood Chain mainnet since 15 Dec 2026 {economicsState().split ? '(vaults and fees). Privacy pools, private sends, private bridge-out and the relayer are live since 17 Dec 2026. The 40/50/10 revenue split and the $LOCK buyback and burn are live since 19 Dec 2026. The cross-chain bridge is not deployed yet.' : '(vaults and fees; the revenue split starts with the $LOCK buyback). Privacy pools, private sends, private bridge-out and the relayer are live since 17 Dec 2026. The $LOCK buyback and the cross-chain bridge are not deployed yet.'}</dd></div>
          <div><dt>$OMEGA</dt><dd>{omegaLaunchText('Launches on Pons (Robinhood Chain). Not launched yet.')} <Link className="textlink" to="/token">$OMEGA page</Link></dd></div>
          <div><dt>Source code</dt><dd>Public on GitHub: <a className="textlink" href={GITHUB_URL} target="_blank" rel="noopener noreferrer">{GITHUB_URL.replace(/^https?:\/\//, '')}</a></dd></div>
          <div><dt>Custody</dt><dd>Non-custodial by design. No admin, team member or server can move user funds.</dd></div>
        </dl>
      </Sec>

      <Sec id="contracts" no="T2" title="Verified contracts and explorers">
        <p className="muted">Only entries verified read-only against the public RPC. Omega’s own contracts are listed below too (also at api.omegavault.tech/v1/contracts).</p>
        <div className="table-wrap">
        <table className="ledger data">
          <thead><tr><th>Contract</th><th>Network</th><th>Address</th><th>Evidence</th></tr></thead>
          <tbody>
            <tr><td>HoodLock RobinhoodLocker</td><td>Robinhood Chain 4663</td><td><a className="textlink" href={`${EXPLORER}/address/${LOCKER}`} target="_blank" rel="noopener noreferrer">{LOCKER}</a></td><td>Bytecode present; fee 0.005 ETH (read 2026-12-14). Live lock counts below.</td></tr>
            {OMEGA_CONTRACTS_4663.map((c) => <tr key={c.key}><td>{c.name}</td><td>Robinhood Chain 4663</td><td><a className="textlink" href={`${EXPLORER}/address/${c.address}`} target="_blank" rel="noopener noreferrer">{c.address}</a></td><td>{c.what} Deployed {c.deployed ?? '2026-12-15'}; bytecode matches the published plan.</td></tr>)}
          </tbody>
        </table>
        </div>
        <p>Explorer: <a className="textlink" href={EXPLORER} target="_blank" rel="noopener noreferrer">robinhoodchain.blockscout.com</a></p>
      </Sec>

      <Sec id="networks" no="T3" title="Networks">
        <div className="table-wrap">
        <table className="ledger data">
          <thead><tr><th>Network</th><th>Chain id</th><th>Omega status</th><th>Finality</th></tr></thead>
          <tbody>
            <tr><td>Robinhood Chain</td><td>4663</td><td>Live: reads, and transactions you sign in your own wallet (swaps through the Omega swap contract, bridges, HoodLock, approvals). Omega’s core contracts deployed (vaults, fees) and privacy pools live.</td><td>Sequencer soft-confirm, then batch posted to Ethereum, then Ethereum finality (~13 min after posting)</td></tr>
            <tr><td>Robinhood Chain Testnet</td><td>46630</td><td>Test network, used for testing</td><td>Same model</td></tr>
            <tr><td>Local test chain</td><td>31337</td><td>Local tests</td><td>Instant</td></tr>
          </tbody>
        </table>
        </div>
        <p className="muted">Wallets: injected browser wallets (EIP-6963). <Avail id="walletconnect" label="WalletConnect" /></p>
      </Sec>

      <Sec id="model" no="T4" title="Security model">
        <ul className="con-list">
          <li>Vaults move only with a post-quantum (ML-DSA-65) signature from an enrolled device. Your ordinary wallet key has no authority over a vault, and your ordinary wallet is not made quantum resistant.</li>
          <li>Quantum Privacy Pools add a post-quantum (ML-DSA) signature to every spend. Their zero-knowledge proofs (PLONK on BN254) remain classical, so the pool itself is not quantum resistant.</li>
          <li>Vault contracts (live) are immutable: no admin, no proxy, no delegatecall. Recovery is timelocked and cancellable by any enrolled device.</li>
          <li>Fee contracts are separate from vaults, pool principal and HoodLock funds. There is no sweep function; pausing blocks new intake only.</li>
          <li>Privacy pools hide the link between a deposit and a withdrawal, not the deposit or withdrawal.</li>
          <li>Screening reports “no known risk found” at best. It never says safe.</li>
        </ul>
      </Sec>

      <Sec id="testing" no="T5" title="Testing">
        <p>Contracts, circuits and client cryptography have unit, fuzz and invariant tests. Smart contracts can have bugs. Use at your own risk.</p>
      </Sec>

      <Sec id="disclosure" no="T6" title="Security disclosure">
        <p>{DISCLOSURE_CHANNEL ? <>Report vulnerabilities to <a className="textlink" href={DISCLOSURE_CHANNEL}>{DISCLOSURE_CHANNEL}</a>.</> : <>How to report a vulnerability, and what is in scope: <a className="textlink" href={`${DOCS_URL}/developers/security-contact-and-disclosure`} target="_blank" rel="noopener noreferrer">security disclosure</a>. Omega will never ask for a seed phrase, private key, device key, recovery key or note secret.</>}</p>
      </Sec>

      <Sec id="fees" no="T7" title="Service fees">
        <p>Security checks (screening, allowance review, address checks), vault recovery and this transparency data are free and never need $OMEGA. Other products take a small fee, for example 0.10% on bridges, HoodLock locks and vault withdrawals, and 0.30% on swaps (0.10% between stablecoins); no fee can ever be above 1%. Every fee is shown before you approve. <Link className="textlink" to="/proof#fees">Full fee table</Link>. Gas, pool fees, bridge fees and HoodLock’s own lock fee go to others and are never counted as Omega fees.</p>
      </Sec>

      <Sec id="hoodlock" no="T8" title="HoodLock relationship">
        <p>Omega is an independent security and privacy branch of the HoodLock ecosystem, with its own brand, products and token. HoodLock keeps its identity, contracts and $LOCK. Omega reads HoodLock’s locker and never modifies its contracts. 40 % of Omega’s product fees are reserved to buy $LOCK and burn it; {economicsState().buyback ? 'the buyback contracts are live on Robinhood Chain and buy on the Uniswap v3 LOCK/WETH pool, and every purchase and burn is public on-chain.' : '$LOCK and its pool are chosen, but the buyback contracts are not deployed yet, so nothing has been bought or burned.'}</p>
        <HoodLockFact compact />
      </Sec>

      <Sec id="token" no="T9" title="$OMEGA utility">
        <p>Defined utility: eligibility for weekly rewards from Omega’s product fees when $OMEGA is locked on HoodLock. Holding it in a wallet is not enough. It is never needed for security tools. <b>{omegaLaunchText('$OMEGA has not launched yet.')}</b> It is a Pons token with Pons’s fixed supply of 1,000,000,000 tokens. No price or launch date is announced here, and no return is promised. <Link className="textlink" to="/token">$OMEGA page</Link> <Link className="textlink" to="/legal/rewards">Rewards disclosure</Link></p>
      </Sec>

      <Sec id="source" no="T10" title="Source code">
        <p>The full source (apps, services, SDK and contracts) is public at <a className="textlink" href={GITHUB_URL} target="_blank" rel="noopener noreferrer">{GITHUB_URL.replace(/^https?:\/\//, '')}</a>. The address of every deployed contract is listed in the <a className="textlink" href={`${DOCS_URL}/developers/contracts`} target="_blank" rel="noopener noreferrer">contracts reference</a>.</p>
      </Sec>

      <Sec id="docs" no="T11" title="Documentation">
        <p>User and developer docs (vaults, recovery, privacy visibility, fees, rewards, SDK, API, contracts, threat models) are at <a className="textlink" href={DOCS_URL} target="_blank" rel="noopener noreferrer">{DOCS_URL.replace(/^https?:\/\//, '')}</a>. The public API’s contract: <a className="textlink" href="https://api.omegavault.tech/v1/openapi.json" target="_blank" rel="noopener noreferrer">openapi.json</a>. Also: <Link className="textlink" to="/status">Status</Link> · <Link className="textlink" to="/privacy-policy">Privacy policy</Link> · <Link className="textlink" to="/terms">Terms</Link> · <Link className="textlink" to="/legal/risk">Risk disclosures</Link>.</p>
      </Sec>

      <Sec id="contact" no="T12" title="Contact">
        <p>{CONTACT ? <a className="textlink" href={CONTACT}>{CONTACT}</a> : <>No contact address is published. For security reports, see <a className="textlink" href="#disclosure">Security disclosure</a>.</>}</p>
      </Sec>
    </div>
  );
}
