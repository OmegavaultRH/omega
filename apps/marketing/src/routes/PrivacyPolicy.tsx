import { CONTACT } from '../config.ts';
import { Link } from '../lib/router.tsx';
import { EXTENSION_HOSTS, EXTENSION_LOCAL_DATA, PHONE_APP_HOSTS, PHONE_APP_LOCAL_DATA, POLICY_UPDATED, SITE_HOSTS, SITE_LOCAL_DATA, WEB_APP_EXTRA_HOSTS, type HostUse } from '../content/privacyPolicy.ts';

function Hosts({ rows, caption }: { rows: readonly HostUse[]; caption: string }) {
  return (
    <div className="table-wrap">
      <table className="ledger">
        <caption className="micro">{caption}</caption>
        <thead><tr><th>server</th><th>why it is contacted</th><th>what it can see</th></tr></thead>
        <tbody>{rows.map((h) => <tr key={h.host}><td><span className="data">{h.host.replace(/^https:\/\//, '')}</span><br /><span className="muted">{h.who}</span></td><td>{h.why}</td><td>{h.sees}</td></tr>)}</tbody>
      </table>
    </div>
  );
}

/**
 * Privacy policy for the website, the web app (with its built-in wallet), the Omega Wallet phone app (the App Store
 * and Google Play listings link here) and the browser extension (the Chrome Web
 * Store listing links here, so the extension section stays even while the extension is not offered yet).
 * Every statement is checked against the code by tests/legal/privacy-policy.test.ts where the code can be checked.
 */
export default function PrivacyPolicy() {
  return (
    <div className="page page-top legal policy">
      <div className="kicker"><span className="micro">Privacy policy</span><span className="micro muted">Last updated {POLICY_UPDATED}</span></div>
      <h1 className="display status-title">Privacy policy</h1>
      <article className="doc prose">
        <p className="policy-meta muted">Covers the OMEGA website (omegavault.tech), the web app (app.omegavault.tech) including its built-in wallet, the Omega Wallet phone app for iOS and Android, and the OMEGA browser extension. Written in plain language and checked against the code.</p>

        <h2>In short</h2>
        <ul>
          <li>OMEGA has no accounts, no sign-up, no cookies, no analytics and no advertising. Nothing tracks you across sites.</li>
          <li>Your keys and private notes are created and kept on your device, encrypted with a passphrase only you know. OMEGA never receives them and cannot recover them.</li>
          <li>OMEGA does not collect, sell or share personal data. Your wallet keys and recovery phrase are never sent to OMEGA’s servers, from the web app, the phone app or the extension.</li>
          <li>To show you blockchain data, your device talks directly to public blockchain servers (RPCs) and, when you ask for a bridge or swap quote, to the partner that gives the quote. Those servers see your IP address and what you ask for. They are listed below.</li>
          <li>Blockchains are public. Anything you do on chain can be seen by anyone, permanently.</li>
        </ul>

        <h2>The web app’s built-in wallet</h2>
        <p>You can create a wallet (with a recovery phrase) or import one directly in the web app at app.omegavault.tech; there is nothing to install. The wallet is kept in your browser’s storage for app.omegavault.tech on this device, encrypted with your password. The password is never stored.</p>
        <p>Your keys and recovery phrase are never sent to OMEGA’s servers, or to anyone else. Transactions are signed in your browser only after you approve them, and the signed transaction goes to the network’s public RPC listed below. Clearing this site’s data in your browser removes the wallet from this device, so keep your recovery phrase safe and offline: OMEGA cannot recover it for you.</p>

        <h2>The Omega Wallet phone app</h2>
        <p>Omega Wallet is the OMEGA app for iPhone and Android (app id tech.omegavault.app). It has no accounts and no sign-up, and it contains no analytics, advertising or tracking code. Your wallet is a key pair made and kept on your phone; OMEGA never receives it.</p>
        <h3>Permissions</h3>
        <ul>
          <li><strong>Camera</strong>: used only to scan a QR code you choose to scan (for example a linking code shown by your other device, or an address). The app asks first. Camera frames are processed on the phone and are never stored or uploaded.</li>
          <li><strong>Face ID or fingerprint</strong>: optional, only to unlock the keys stored encrypted on the phone. The check is done by the phone’s operating system; the app only learns whether it succeeded, and no face or fingerprint data reaches the app or leaves the phone. Your password always works too.</li>
        </ul>
        <h3>What it stores on your phone</h3>
        <p>Secrets are encrypted with your password or passphrase and kept in the phone’s secure storage (the iOS Keychain or storage encrypted with a key in the Android Keystore), on this device only: never synced to iCloud or Google, and they cannot be restored to another phone from a backup. Other data (no secrets) stays in the app’s own storage on the phone, which your phone may include in its own backups.</p>
        <div className="table-wrap">
          <table className="ledger">
            <caption className="micro">Phone app storage</caption>
            <thead><tr><th>what</th><th>how it is protected</th></tr></thead>
            <tbody>{PHONE_APP_LOCAL_DATA.map((d) => <tr key={d.key}><td>{d.what}<br /><span className="data muted">{d.key}</span></td><td>{d.protection}</td></tr>)}</tbody>
          </table>
        </div>
        <h3>Which servers it contacts</h3>
        <p>The app talks directly to the servers below, only to do what you ask. They see your IP address and what is needed to answer: for reads and quotes that is your public wallet address, tokens and amounts; for a transaction it is the signed transaction you approved. Your keys, recovery phrase and passwords are never sent.</p>
        <Hosts rows={PHONE_APP_HOSTS} caption="Phone app network access" />
        <p>Some buttons open a page on omegavault.tech or app.omegavault.tech in your phone’s browser; this policy covers those pages too.</p>
        <h3>Erasing your data</h3>
        <p>Settings → “Erase local data” deletes the encrypted wallet, keys, settings and activity from the phone. Use it before you delete the app: on iPhone, items in the Keychain can stay on the phone after the app is deleted. Write down your recovery phrase and vault backup words first: without them nobody, including OMEGA, can restore your wallet.</p>

        <h2>The browser extension</h2>
        <p>The OMEGA browser extension for Chrome and Firefox (also offered as a download from OMEGA’s GitHub releases). This section describes what it does once you install it.</p>
        <h3>What it stores on your computer</h3>
        <p>Everything is kept in the browser’s extension storage on this computer only. Nothing is synced to a cloud account (the extension does not use <code>storage.sync</code>). Uninstalling the extension deletes all of it.</p>
        <div className="table-wrap">
          <table className="ledger">
            <caption className="micro">Extension storage (chrome.storage.local)</caption>
            <thead><tr><th>what</th><th>how it is protected</th></tr></thead>
            <tbody>{EXTENSION_LOCAL_DATA.map((d) => <tr key={d.key}><td>{d.what}<br /><span className="data muted">{d.key}</span></td><td>{d.protection}</td></tr>)}</tbody>
          </table>
        </div>
        <p>While your device key is unlocked, an unlock session is kept in the browser’s session storage, which lives in memory, is readable only by the extension itself and is cleared when the browser closes or the extension locks (after 1 to 5 minutes without use, as you choose). The built-in wallet works the same way: while it is unlocked, its keys are kept there re-encrypted under a temporary key, and they are removed when it locks (also after at most 30 minutes, and when the browser closes).</p>

        <h3>Which servers it contacts</h3>
        <p>The extension can contact only the servers below. This list is enforced by the extension’s security policy: the browser blocks any other connection.</p>
        <Hosts rows={EXTENSION_HOSTS} caption="Extension network access (content security policy connect-src)" />
        <p>When you send a transaction for signing, the extension either signs it with its built-in wallet after you approve it (and sends the signed transaction to the network’s public RPC listed above), or opens the OMEGA web app (app.omegavault.tech) in a tab so your own wallet signs there; only that web app can talk to the extension, and only to fetch the transaction you started and report its hash back. Wallet keys are never sent anywhere.</p>

        <h3>Websites you allow</h3>
        <p>The extension reads nothing from the websites you visit. If you add a site so it can ask OMEGA to review a transaction, the browser asks for your permission for that one site. The extension then receives only the transaction that site proposes, plus the site’s address as the browser reports it. It does not read pages, forms, cookies, history or your clipboard. You can remove a site at any time; the permission is then given back.</p>
        <p>If you have a built-in wallet, a site you allowed also sees an “Omega” wallet option. It learns your account address only after you approve a connection in an OMEGA window, and every signature or transaction it asks for opens an OMEGA window first; nothing is signed until you approve it there. You can disconnect a site at any time.</p>

        <h2>The web app</h2>
        <p>The web app stores your settings, transaction status and address book in your browser’s local storage, and your encrypted device key and encrypted private notes in the browser’s database (IndexedDB). Keys and notes are encrypted with your passphrase before they are stored; plain copies never leave memory.</p>
        <p>The web app can contact the same public servers as the extension (listed above). Besides those, it contacts:</p>
        <Hosts rows={WEB_APP_EXTRA_HOSTS} caption="Additional web app network access" />
        <p>Your own wallet app (for example a browser wallet, or a phone wallet you connect through WalletConnect) has its own privacy policy.</p>

        <h2>This website</h2>
        <p>The website uses no cookies, no analytics and no third-party scripts or fonts. Its live figures come from one server:</p>
        <Hosts rows={SITE_HOSTS} caption="Website network access" />
        <p>It keeps a few small settings in your browser’s local storage, on this computer only:</p>
        <div className="table-wrap">
          <table className="ledger">
            <caption className="micro">Website storage (localStorage)</caption>
            <thead><tr><th>what</th><th>how it is protected</th></tr></thead>
            <tbody>{SITE_LOCAL_DATA.map((d) => <tr key={d.key}><td>{d.what}<br /><span className="data muted">{d.key}</span></td><td>{d.protection}</td></tr>)}</tbody>
          </table>
        </div>

        <h2>OMEGA’s own servers</h2>
        <p>The public API (api.omegavault.tech) serves public data only and has no user accounts. Its request log records the method, the route (without query strings or addresses), the response code, the duration and a random request id. It does not log IP addresses, wallet addresses or browser details. Your IP address is used in memory for rate limiting and then discarded.</p>
        <p>The website and web app are hosted on Vercel and the API on Railway. Like any host, they process your IP address to deliver the pages and may keep their own access logs for a limited time under their own policies.</p>

        <h2>Public blockchain data</h2>
        <p>Transactions, addresses, amounts and times on Robinhood Chain, Ethereum and other networks are public and cannot be deleted by OMEGA or anyone else. A privacy pool reduces some links between your deposits and withdrawals; it does not hide who you are, and it does not hide your IP address from the servers you talk to.</p>

        <h2>Your choices</h2>
        <ul>
          <li>Delete local data at any time: clear this site’s data in your browser, remove the extension, or use “Erase local data” in the Omega Wallet app. Keep your recovery phrase and recovery kit first.</li>
          <li>Revoke a website’s access in the extension’s Sites list, or in the browser’s extension settings.</li>
          <li>Because OMEGA does not hold personal data about you, there is nothing for us to export or delete on our side. Data held by the third parties listed above is governed by their policies.</li>
        </ul>

        <h2>Children</h2>
        <p>OMEGA is not intended for children and is not designed to collect any information from them.</p>

        <h2>Changes and contact</h2>
        <p>Any change to this policy is published on this page with a new date. {CONTACT ? <>Questions: {CONTACT}.</> : null} See also the <Link className="textlink" to="/terms">terms of use</Link>.</p>
      </article>
    </div>
  );
}
