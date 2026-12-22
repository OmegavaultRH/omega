/**
 * Privacy policy facts, kept as data so tests can hold them against the code (tests/legal/privacy-policy.test.ts):
 * the extension's connect-src hosts (apps/extension/src/shared/csp.ts), its storage.local allow-list
 * (apps/extension/src/shared/store.ts LOCAL_KEYS) and the web app's connect-src (apps/web/csp.config.ts).
 * If one of those changes, the test fails until this page says the same thing.
 */
export const POLICY_UPDATED = '2026-12-22';

export interface HostUse { host: string; who: string; why: string; sees: string }

const RH = 'Robinhood Chain (public RPC)';
const ETH = 'PublicNode (public Ethereum RPC)';
export const EXTENSION_HOSTS: readonly HostUse[] = [
  { host: 'https://rpc.mainnet.chain.robinhood.com', who: RH, why: 'Read balances, approvals, HoodLock locks, quotes and transaction status on Robinhood Chain.', sees: 'Your IP address, the addresses and contracts queried, timing.' },
  { host: 'https://rpc.testnet.chain.robinhood.com', who: RH, why: 'The same reads on Robinhood Chain testnet, only when you choose testnet.', sees: 'Your IP address, the addresses and contracts queried, timing.' },
  { host: 'https://ethereum-rpc.publicnode.com', who: ETH, why: 'Read the status of an official bridge deposit or withdrawal on Ethereum.', sees: 'Your IP address, the transaction or address queried, timing.' },
  { host: 'https://ethereum-sepolia-rpc.publicnode.com', who: ETH, why: 'The same, on the Sepolia test network.', sees: 'Your IP address, the transaction or address queried, timing.' },
  { host: 'https://mainnet.base.org', who: 'Base (public RPC)', why: 'Read balances, swap prices and transaction status on Base, check a Base send or swap before you sign it, and send a Base transaction you approve in the built-in wallet (extension or web app), only when you choose Base.', sees: 'Your IP address, the addresses and contracts queried, the transactions checked or sent, timing.' },
  { host: 'https://base-mainnet.g.alchemy.com', who: 'Alchemy (Base RPC provider)', why: 'The same Base reads and Base transactions as the public Base RPC above, through a dedicated provider so they stay fast; the web app and the extension use it when it is configured in the build and the public Base RPC otherwise.', sees: 'Your IP address, the addresses you look at on Base, and the Base transactions you send from the built-in wallet.' },
  { host: 'https://app.across.to', who: 'Across (bridge)', why: 'Bridge quotes and fill status, only when you compare bridge routes.', sees: 'Your IP address, the tokens, amount and chains of the quote, and the addresses the route needs.' },
  { host: 'https://api.relay.link', who: 'Relay (bridge)', why: 'Bridge quotes and fill status, only when you compare bridge routes.', sees: 'Your IP address, the tokens, amount and chains of the quote, and the addresses the route needs.' },
  { host: 'https://api.omegavault.tech', who: 'OMEGA public API', why: 'The picture a token’s creator chose, for tokens that are not on the verified list (verified logos are built into the extension). The server downloads and re-encodes the picture; it is shown marked “from the creator · not verified”.', sees: 'Your IP address (used in memory for rate limiting, not logged) and the token’s contract address. No wallet address and no cookies are sent.' },
  { host: 'https://app.omegavault.tech', who: 'OMEGA web app', why: 'Downloads the published proving keys for privacy pools, the first time you make a private withdrawal or private send on this computer. Each file is checked against a fingerprint list built into the extension. The browser asks for your permission first.', sees: 'Your IP address and which key files are downloaded. No wallet address, note or key is sent.' },
  { host: 'https://relay.omegavault.tech', who: 'OMEGA relayer', why: 'Sends a privacy-pool withdrawal or private send for you, only if you choose the relayer, and publishes the pools’ approved-deposit list. The browser asks for your permission first.', sees: 'Your IP address and the recipient, amount, fee and timing of that request (the same details the transaction then shows on chain). Never your note secrets or keys.' },
];

export const WEB_APP_EXTRA_HOSTS: readonly HostUse[] = [
  { host: 'https://arb1.arbitrum.io', who: 'Arbitrum One (public RPC)', why: 'Web app: read balances, swap prices and transaction status on Arbitrum One, check an Arbitrum One send, swap or vault transaction before you sign it, and send an Arbitrum One transaction you approve, only when you choose Arbitrum One.', sees: 'Your IP address, the addresses and contracts queried, the transactions checked or sent, timing.' },
  { host: 'https://aggregator-api.kyberswap.com', who: 'KyberSwap', why: 'Swap price comparison (quotes only), when you ask for a swap quote.', sees: 'Your IP address, the tokens and amount of the quote.' },
  { host: 'https://api.paraswap.io', who: 'ParaSwap', why: 'Swap price comparison (quotes only), when you ask for a swap quote.', sees: 'Your IP address, the tokens and amount of the quote.' },
  { host: 'https://robinhoodchain.blockscout.com', who: 'Blockscout (Robinhood Chain explorer)', why: 'The list of past approvals of the address you check, when you press Check on the Security page. Each permission is then read again from the chain itself.', sees: 'Your IP address and the address you check.' },
  { host: 'https://hoodlock.tech', who: 'HoodLock', why: 'The list of tokens in your wallet, when you open the token field of the lock form.', sees: 'Your IP address and the wallet address you are looking at.' },
  { host: 'https://api.omegavault.tech', who: 'OMEGA public API', why: 'Public figures: fees, earnings split, HoodLock statistics, status. Your reward proof only if you ask for it. On the Agents page, only when the network refuses the search for your agent wallets or their requests: the agent wallets created for your address and the requests made on one of them (public chain data, each checked again on chain).', sees: 'Your IP address (used in memory for rate limiting, not logged). An address only when you request its reward proof, or your address or an agent wallet’s address in that Agents page fallback.' },
  { host: 'https://relay.walletconnect.org', who: 'WalletConnect (Reown)', why: 'Connects a phone wallet to the web app by QR code, only if you choose WalletConnect.', sees: 'Your IP address, the wallet app you connect, the connection request and the transactions sent to your wallet for signing (end-to-end encrypted between the web app and your wallet).' },
  { host: 'https://relay.omegavault.tech', who: 'OMEGA relayer', why: 'Sends a privacy-pool withdrawal or private action for you, only if you choose the relayer, and publishes the pools’ approved-deposit list.', sees: 'Your IP address and the recipient, amount, fee and timing of that request. Never your note secrets.' },
];

export const SITE_HOSTS: readonly HostUse[] = [
  { host: 'https://api.omegavault.tech', who: 'OMEGA public API', why: 'The live figures on Proof, Status and the fee table.', sees: 'Your IP address (used in memory for rate limiting, not logged). No address or identifier is sent.' },
];

export interface LocalItem { what: string; key: string; protection: string }
/** Exactly the keys apps/extension may write to chrome.storage.local (LOCAL_KEYS). */
export const EXTENSION_LOCAL_DATA: readonly LocalItem[] = [
  { key: 'omega.settings', what: 'Settings: auto-lock time, motion, sound, theme, text view.', protection: 'Plain, not sensitive.' },
  { key: 'omega.profile', what: 'Whether you finished onboarding, demo mode, and the address you chose to watch.', protection: 'Plain. The watched address is public chain data.' },
  { key: 'omega.vault', what: 'Your post-quantum device key (ML-DSA-65).', protection: 'Encrypted with your passphrase (Argon2id, XChaCha20-Poly1305). The passphrase is never stored.' },
  { key: 'omega.vaults', what: 'The vaults you created, linked or recovered in this extension: network, vault address, a label, the kind of backup, and the public set-up details (public keys and signed proofs) needed to activate it.', protection: 'Plain, no secrets.' },
  { key: 'omega.privacyNotes', what: 'Only if you use privacy pools: your private notes file, which lets you take your money out of a pool.', protection: 'Encrypted with your notes passphrase (Argon2id, XChaCha20-Poly1305). The passphrase is never stored.' },
  { key: 'omega.recovery', what: 'Recovery metadata: a hash of your recovery public key, so the app can check a recovery kit.', protection: 'No secret: the recovery key itself is never stored.' },
  { key: 'omega.grants', what: 'The websites you allowed to ask Omega for a transaction review.', protection: 'Plain. Removed when you revoke a site.' },
  { key: 'omega.jobs', what: 'Transactions you started and their status (pending, confirmed, failed).', protection: 'Plain, no secrets.' },
  { key: 'omega.reviews', what: 'Review requests sent by sites you allowed: the site’s origin and the proposed transaction.', protection: 'Plain, no secrets. Expired requests are pruned.' },
  { key: 'omega.audit', what: 'A local activity log (time and a short description of what happened).', protection: 'Plain, never sent anywhere.' },
  { key: 'omega.missions', what: 'Which guided steps you completed.', protection: 'Plain.' },
  { key: 'omega.addressBook', what: 'Labels you typed for addresses.', protection: 'Plain, never sent anywhere.' },
  { key: 'omega.wallet', what: 'Your built-in wallet, if you create or import one: the recovery phrase and any imported private keys, plus the public account list (addresses, labels).', protection: 'The phrase and keys are encrypted with your password (Argon2id, AES-256-GCM) and never leave this computer. The password is never stored.' },
  { key: 'omega.walletConnections', what: 'Websites you connected to your built-in wallet, and which account each one can see.', protection: 'Plain, no secrets. Removed when you disconnect a site or remove its access.' },
  { key: 'omega.wcSessions', what: 'Only if you use WalletConnect: the apps you connected through it, with their name and web address, the accounts and networks each one can see, and when the connection expires.', protection: 'Plain, no wallet keys. Removed when you disconnect the app, when the connection expires, or when you remove the wallet.' },
  { key: 'omega.walletconnect', what: 'Only if you use WalletConnect: the WalletConnect library’s own connection data, so a connected app stays connected.', protection: 'Kept on this device, never holds your wallet keys. It holds the keys that encrypt each WalletConnect connection. Removed when you remove the wallet from this browser.' },
];

/** What this website keeps in your browser's local storage (no cookies). Keys match apps/marketing/src. */
export const SITE_LOCAL_DATA: readonly LocalItem[] = [
  { key: 'omega.site.theme', what: 'Light or dark look, if you chose one.', protection: 'Plain, not sensitive. Never sent anywhere.' },
  { key: 'omega.site.motion', what: 'Whether animations are switched off.', protection: 'Plain, not sensitive. Never sent anywhere.' },
  { key: 'omega.lab.finished.v1', what: 'Which explainer exhibits you finished.', protection: 'Plain, not sensitive. Never sent anywhere.' },
];

/**
 * The Omega Wallet phone app (iOS and Android, app id tech.omegavault.app). The phone has no content security policy
 * to read, so this list follows the network calls in apps/mobile (src/chain, src/lib, the shared @omega/chain clients).
 */
export const PHONE_APP_HOSTS: readonly HostUse[] = [
  { host: 'https://rpc.mainnet.chain.robinhood.com', who: RH, why: 'Read balances, approvals, HoodLock locks, vaults, quotes and transaction status on Robinhood Chain, and send the transactions you approve.', sees: 'Your IP address, your public wallet address, the addresses and contracts queried, the signed transactions you send, timing.' },
  { host: 'https://ethereum-rpc.publicnode.com', who: ETH, why: 'Read the status of a bridge transfer on Ethereum, and send an Ethereum transaction you approve (for example collecting an official bridge withdrawal).', sees: 'Your IP address, the transaction or address queried, the signed transactions you send, timing.' },
  { host: 'https://app.across.to', who: 'Across (bridge)', why: 'Bridge quotes and fill status, only when you compare bridge routes.', sees: 'Your IP address, the tokens, amount and chains of the quote, and your public wallet address (where the money is sent).' },
  { host: 'https://api.relay.link', who: 'Relay (bridge)', why: 'Bridge quotes and fill status, only when you compare bridge routes.', sees: 'Your IP address, the tokens, amount and chains of the quote, and your public wallet address (where the money is sent).' },
  { host: 'https://aggregator-api.kyberswap.com', who: 'KyberSwap', why: 'Swap price comparison (quotes only), when you ask for a swap quote.', sees: 'Your IP address, the tokens and amount of the quote.' },
  { host: 'https://api.paraswap.io', who: 'ParaSwap', why: 'Swap price comparison (quotes only), when you ask for a swap quote.', sees: 'Your IP address, the tokens and amount of the quote.' },
  { host: 'https://api.omegavault.tech', who: 'OMEGA public API', why: 'The picture a token’s creator chose, for tokens that are not on the verified list (verified logos are built into the app).', sees: 'Your IP address (used in memory for rate limiting, not logged) and the token’s contract address. No wallet address is sent.' },  { host: 'https://relay.omegavault.tech', who: 'OMEGA relayer', why: 'Only if you use privacy pools: sends a private withdrawal for you when you choose the relayer, and publishes the pools’ approved-deposit list used to make the proof.', sees: 'Your IP address and the recipient, amount, fee and timing of that request (the same details the transaction then shows on chain). Never your note secrets or keys.' },
  { host: 'https://app.omegavault.tech', who: 'OMEGA web app', why: 'Only if you use privacy pools: the proving-key files, downloaded once and checked against fingerprints built into the app.', sees: 'Your IP address and which key file is downloaded. Nothing about you or your notes.' },
];

/** What the phone app keeps on the phone. Keys match apps/mobile/src (keystore.ts, secureKeys.ts, store.ts, jobStore.ts). */
export const PHONE_APP_LOCAL_DATA: readonly LocalItem[] = [
  { key: 'omega.wallet.sealed.v1', what: 'Your wallet, if you create or import one: the recovery phrase and any imported private keys, plus the public account list.', protection: 'Encrypted with your password (Argon2id, XChaCha20-Poly1305), then kept in the phone’s secure storage (iOS Keychain, or storage encrypted with an Android Keystore key), on this device only. The password is never stored.' },
  { key: 'omega.wallet.bio.v1', what: 'Only if you turn on Face ID or fingerprint: a key that opens your encrypted wallet.', protection: 'In the phone’s secure storage, released by the operating system only after Face ID or fingerprint succeeds. On this device only.' },
  { key: 'omega.device.omgk.v1', what: 'Your post-quantum vault key (ML-DSA-65), if you create or link a vault.', protection: 'Encrypted with your passphrase, then kept in the phone’s secure storage, on this device only. The passphrase is never stored.' },
  { key: 'omega.device.wrap.v1', what: 'The key that wraps your vault key file.', protection: 'In the phone’s secure storage, on this device only; behind Face ID or fingerprint if you turn that on.' },
  { key: 'omega.recovery.keyhash.v1', what: 'A hash of your vault recovery key, so the app can check a backup.', protection: 'No secret: the recovery key itself is never stored.' },
  { key: 'omega.app.v1', what: 'Settings, the address you watch, labels you typed, vault set-up details (public keys and signed proofs) and which guided steps you finished.', protection: 'In the app’s own storage on this phone. No secrets.' },
  { key: 'omega.activity.v1', what: 'Transactions you started and their status.', protection: 'In the app’s own storage on this phone. No secrets.' },  { key: 'privacy/notes.omgs', what: 'Only if you use privacy pools: your private notes file, which lets you take your money out of a pool.', protection: 'Encrypted with your notes passphrase (Argon2id, XChaCha20-Poly1305). The passphrase is never stored. In the app’s documents folder, which an iOS device backup includes (still encrypted).' },
  { key: 'privacy/keys', what: 'Only if you use privacy pools: the public proving-key files for the pools.', protection: 'Public data, no secrets.' },
];
