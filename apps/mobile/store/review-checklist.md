# Pre-submission review checklist: Omega Wallet

App id `tech.omegavault.app` (iOS and Android), name "Omega Wallet", version 1.0.0. Reviewed against the code on
2026-12-19 and the Apple App Review Guidelines and Google Play Developer Policy as they stood then. Policy numbers move;
re-read the current text of each section named here before you submit. Every box needs evidence: a device recording, a
build log or a test run. Legal points (export, securities, licensing) are marked **counsel** and need a lawyer's yes.

## 1. Build and identity

- [x] App id `tech.omegavault.app`, name, version 1.0.0, build 1 / versionCode 1 in `app.json` (`test/storeConfig.test.ts`)
- [x] Store icon 1024×1024 without alpha, Android adaptive icon (foreground, monochrome, background colour), light and
      dark splash, all drawn from the official mark (`scripts/gen-app-icons.mjs`)
- [x] `eas.json` with development, preview and production profiles; no account ids or secrets in the repo
- [x] No OTA code updates (`expo-updates` not installed), no remote code, no WebView (Apple 2.5.2, Play device abuse)
- [x] `npx expo prebuild` generates both native projects with the new ids (checked 2026-12-19, not committed)
- [ ] Dev-client builds on a physical iPhone and a physical Android phone
- [ ] Release build with Hermes; the `npm test` logic re-run on a device (ML-DSA vectors, Argon2id timing, getRandomValues)
- [ ] Apple team, App Store Connect app record and Play Console app created for `tech.omegavault.app` (founder)
- [ ] One pipeline for store uploads (EAS or the GitHub workflow), so build numbers never collide (README)

## 2. Apple App Review Guidelines

| Guideline | What it asks | Omega Wallet | State |
| --- | --- | --- | --- |
| 3.1.5(i) Wallets | Apps may store virtual currency only if the developer is enrolled **as an organization**. | Needs the Apple Developer Program enrolment as a company (D-U-N-S). A personal account is rejected. | Founder |
| 3.1.5(ii) Mining | No on-device mining. | None. | OK |
| 3.1.5(iii) Exchanges | Trading must happen on an approved exchange offered by the exchange itself. | Swaps are signed by the user's own key against on-chain contracts (non-custodial, no order book, no fiat). Wallets that do this are on the store; say it plainly in the review notes. | Risk: medium |
| 3.1.5(iv) ICOs, crypto-securities | Apps facilitating ICOs, futures or other crypto-securities / quasi-securities trading must come from established banks or licensed firms. | **The Rewards screen** (`app/rewards.tsx`) has a "Buy $OMEGA" button and says lockers "earn 50% of Omega's product fees" every week. A team token with a revenue share reads as a quasi-security to a reviewer. | **Risk: high** (see 5) |
| 3.1.5(v) | No crypto for completing tasks (downloads, invites, posts). | Missions is a checklist with no points or rewards. | OK |
| 3.1.1 / 3.1.3 | Digital goods inside the app need in-app purchase. | No digital goods sold. Crypto trades are not IAP items. Links to the Omega website ("Continue on the Omega website") open a swap the user signs there; no purchase of app features. | OK |
| 2.1 App completeness | No placeholder content, no features that do not work, demo access for review. | Unfinished features are hidden in the store build (see 5). The **Privacy tab** works on the phone: privacy pools (deposit, private withdrawal, emergency exit, notes backup) and stealth addresses. Demo mode exists and is labeled. | OK (see 5) |
| 2.3 Accurate metadata | Store text and screenshots show only what the app does. | `metadata.md` was rewritten to the shipping features only; screenshots must come from the release build. | OK once checked |
| 2.3.7 | No other brands or trademarks in name, subtitle or keywords. | Robinhood, Uniswap, HoodLock appear only in the description. | OK |
| 2.5.2 | No downloading or executing code. | Hermes bundle in the binary; no OTA, no `eval`, no WebView. | OK |
| 4.2 Minimum functionality | More than a website wrapper. | Native wallet, signing, camera pairing. | OK |
| 5.1.1(i) Privacy policy | A privacy policy URL in App Store Connect **and** an easy-to-find link inside the app. | The URL exists (`omegavault.tech/privacy-policy`), but **the app has no link to it**, and the policy does not yet describe the phone app (camera, Face ID, on-device storage). | **Must fix** (see 5) |
| 5.1.1(v) Account deletion | Apps that let people create an account must let them delete it in the app. | Omega Wallet has **no accounts**: no sign-up, no login, no server-side profile, nothing stored by Omega. A wallet is a key pair made and kept only on the phone. "Erase local data" (`app/wipe.tsx`) deletes the encrypted wallet, keys, settings and activity from the phone. Say this in the review notes; the rule does not apply. | OK |
| 5.1.2 Data use | No tracking, no data use without consent. | No analytics, no ads, no tracking (`NSPrivacyTracking` false). | OK |
| Privacy manifest | Required-reason APIs declared. | App manifest declares UserDefaults (CA92.1); React Native and Expo pods ship their own manifests and CocoaPods aggregates them at `pod install` (`privacy_file_aggregation_enabled`). Check the aggregated `PrivacyInfo.xcprivacy` in the archive. | Check on archive |
| Age rating | Questionnaire. | No gambling, no user content, no web browser, no contests. Answer "No" to all content questions; Apple then gives the lowest rating. A finance app may still pick 18+ by choice; choosing 18+ in the questionnaire matches the Play target audience below. | Founder |

### Export compliance (iOS, `ITSAppUsesNonExemptEncryption: true`) **counsel**

- What the app uses: standard, published algorithms only. XChaCha20-Poly1305 and Argon2id to encrypt the wallet on the
  phone (confidentiality, so it is "encryption" for export purposes), secp256k1 ECDSA and ML-DSA-65 (FIPS 204) for
  signatures, SHA-2/SHA-3/Keccak hashes, HTTPS through the OS. No proprietary or non-standard cryptography.
- US classification: a mass-market consumer app with standard cryptography is self-classified as **5D992.c** under
  License Exception ENC §740.17(b)(1). No CCATS, no licence. Since the March 2021 EAR rule, the annual self-classification
  report is no longer required for mass-market end products like this one (it still applies to chips, crypto
  libraries / toolkits sold as such, and non-standard cryptography). Signature-only and authentication functions are
  outside Category 5 Part 2 anyway.
- App Store Connect answers for each build: uses encryption **Yes**; qualifies for an exemption **No** (the wallet
  encryption is for confidentiality, not only authentication); uses standard algorithms instead of, or in addition to,
  Apple's OS encryption **Yes**; then follow the screens (France may ask for an ANSSI declaration if you distribute
  there). Once Apple has accepted the answers it issues a key; add it as `ITSEncryptionExportComplianceCode` in
  `ios.infoPlist` so later builds skip the questions.
- Counsel confirms the 5D992.c / no-report position before the first submission (B-011).

## 3. Google Play policy

| Policy | What it asks | Omega Wallet | State |
| --- | --- | --- | --- |
| Financial Services → crypto exchanges and software wallets | Declare financial features. Exchanges and **custodial** wallets need a licence or registration in many countries (for example the EU under MiCA). | Non-custodial software wallet: Omega never holds keys or funds. Declare "non-custodial software wallet" in App content → Financial features. Re-check the country list in the current policy; restrict distribution where a country requires registration you do not have. | Founder, **counsel** |
| Blockchain-based content | No promotion of earning from trading or tokens; tokenized assets need disclosures. | The Rewards screen's "earn 50% of fees" and "Buy $OMEGA" lines (see 5). | **Risk: high** |
| Target audience | Finance and crypto apps must not target children. | Target audience 18+ only. | Founder |
| Data safety | Form must match what the app does, including data sent to third parties. | See below. | **counsel** |
| Account deletion | Apps with account creation need in-app and web deletion. | No accounts (same as 5.1.1(v)). Answer "No, my app does not allow users to create an account". | OK |
| Permissions | Only needed permissions, with prominent disclosure. | CAMERA (QR linking, explained first), USE_BIOMETRIC, INTERNET, VIBRATE. Microphone, storage, overlay and the old fingerprint permission are removed in `app.json`. | OK |
| New personal accounts | 12 testers for 14 days before production. | Use an organization account to avoid it. | Founder |

### Data safety form

`privacy-label.md` answers "no data collected". Google counts data as **collected** when the app sends it off the
device to a server, including third-party servers the app calls, unless it is processed only in memory to serve the
request. The app sends the user's public wallet address, token amounts and the IP address to public RPCs, Across,
Relay, KyberSwap and ParaSwap when the user asks for a balance, a quote or a broadcast. The safer answer is:

- Data collected: **Financial info → Other financial info** (public wallet address, transaction amounts), purpose
  "App functionality", collection optional: no, processed ephemerally: no (third-party providers may log requests).
- Data shared: **No** (user-initiated transfers to a service the user picked are not "sharing" under Play's exemption).
- Encrypted in transit: Yes. Users can request deletion: not applicable (Omega stores nothing; local erase is in the app).

Apple's "Data Not Collected" stays defensible because Omega itself never receives the data. Counsel picks the final
answers; keep `privacy-label.md` in sync with them.

## 4. Universal links / app links (off in 1.0.0)

- [x] `/.well-known/apple-app-site-association` and `/.well-known/assetlinks.json` prepared for app.omegavault.tech and
      omegavault.tech, paths `/app/*` only, served as `application/json` (`infra/vercel/*/vercel.json`)
- [ ] Apple Team ID and the Play **app signing** SHA-256 filled in (placeholders end in `_NOT_SET`)
- [ ] `associatedDomains`, the Android intent filter and `VERIFIED_LINK_HOSTS` switched on together (README); the store
      config test refuses a half-switched state
- [ ] Link tests extended for the real hosts; links opened on both phones

## 5. Likely rejections in the current app

Fixed in the app on 2026-12-19. Every switch is in `src/lib/storeBuild.ts` and checked by `test/storeBuild.test.ts`.

1. **Rewards screen**: fixed. `STORE_BUILD_HIDES_TOKEN_PROMOTION` hides "Get $OMEGA" (the "Buy $OMEGA" button and the
   $OMEGA on Pons link), "Who earns" and "Where the money goes" (the 40/50/10 split and "earn 50% of Omega's product
   fees"); the revenue summary is not fetched. The screen is now "Your HoodLock locks": the locks of the watched address
   and the way to lock, extend or take out, described as on-chain actions with no earnings. HoodLock no longer prefills
   the $OMEGA address. The marketing site still has the token and rewards pages; keep store text and screenshots free of
   them. **counsel** for the token itself.
2. **Coming-soon features**: fixed. `STORE_BUILD_HIDES_UNFINISHED` removes the Private send kind, the private receive
   code, the WalletConnect section and note, the notification switches and the "Connected sites" row. The official
   bridge works on the phone (ETH both ways, the waiting period followed and the claim on Ethereum signed by the phone),
   so its button is live. Demo-only disabled buttons
   (vault deposit, vault send, device approval) are replaced by a "Demo: nothing is sent" note. Vault create, Activate,
   withdraw, recovery, new backup words and pairing work on the phone and show as Live: the app overrides the shared
   registry for features listed in `STORE_BUILD_READY_ON_PHONE` (each with its screen and test); the registry itself is
   unchanged. Onboarding no longer says the vault comes later or that the app is in development.
   The Privacy tab is back in the tab bar: the privacy pools run on the phone (see 7).
3. **In-app privacy policy link**: fixed. "Privacy policy" (`https://omegavault.tech/privacy-policy`) and "Terms"
   (`https://omegavault.tech/terms`) in Settings → About & support and in the onboarding footer; they open the browser.
4. **Privacy policy text**: fixed. `apps/marketing` has a section "The Omega Wallet phone app": camera (QR codes only,
   on the device), Face ID / fingerprint (unlock only, by the OS), what is stored where (`PHONE_APP_LOCAL_DATA`), the
   servers it calls and what they see (`PHONE_APP_HOSTS`), no analytics or accounts, and "Erase local data" (with the
   note that iOS Keychain items can outlive a deleted app). Not reviewed by counsel.
5. **Support URL / contact**: still open. Both stores need a working support URL (and Play a contact email). The site's
   only contact today is the Telegram channel (`apps/marketing/src/config.ts` CONTACT); a support page or email on
   omegavault.tech is safer for review. Founder.
6. **"OMEGA" wording inside the app**: fixed. Face ID prompts say "Unlock your Omega Wallet" and "Unlock your Omega
   Wallet vault key"; onboarding, Home welcome, unlock screen, Settings, Connect, wipe, receive, diagnostics and pairing
   say "Omega Wallet" where they name the app. The $OMEGA token and "Omega fee" keep their names.
7. **Backup and restore**: unchanged. Create shows the words and a three-word check; Home shows "Back up your recovery
   phrase" until it is done. Show both flows to the reviewer.

Still worth a look before submitting: the privacy pools (section 7); the Swap tab keeps "Continue on the Omega website" for routes the phone cannot
sign (it opens the browser, nothing is sold); swap routes that need a venue the Omega swap contract has not switched on yet say so in the quote.

## 6. Privacy and security on device

- [ ] Aggregated privacy manifest checked in the archive; Data safety form matches section 3
- [ ] Camera and Face ID system prompts appear only after the in-app explanation
- [ ] `allowBackup=false` and `WHEN_UNLOCKED_THIS_DEVICE_ONLY` confirmed on device
- [ ] Screen capture blocked on phrase, recovery and pairing screens (Android); app-switcher cover (iOS)
- [ ] Release Info.plist has no dev-launcher keys (`NSLocalNetworkUsageDescription`, `NSBonjourServices`); the dev
      launcher's build phase removes them in Release

## 7. Accessibility

- [ ] VoiceOver and TalkBack over Home, the review sheet, the hold-to-sign button and the pairing code
- [ ] Font scale 200 % without clipping on key screens
- [ ] Reduce Motion respected
- [ ] Contrast checked in both themes on device

## 8. Review notes (paste into App Store Connect and Play Console)

> Omega Wallet is a non-custodial (self-custody) wallet for Robinhood Chain, an Ethereum layer-2 network. The developer
> never has access to users' keys or funds and runs no exchange, order book or fiat service. There are no accounts: no
> sign-up or login, and no user data on our servers. A wallet is a key pair created and encrypted on the device; Settings
> → "Erase local data" deletes everything from the device.
>
> To review without funds: on the first screen choose "Explore the demo". Demo mode shows clearly labeled sample data and
> lets you open every screen, including the transaction review. To test a real wallet: "Create a new wallet", write down the
> words, pass the three-word check; balances will be zero.
>
> The camera is used only to scan a linking QR code (More → Security → Manage devices → Link this phone). Face ID is optional and only unlocks the
> encrypted key on the device. The app uses standard encryption (export classification 5D992.c, mass market).

## 7. Privacy pools on the phone

The Privacy tab offers deposit into the ETH and USDG privacy pools and the Quantum Privacy Pools, private withdrawal,
emergency exit, the private balance and notes backup. Proofs are made on the phone: a hidden WebView loads a page
shipped inside the app (snarkjs, single-threaded, no network: its content security policy allows no connections), with
the circuit files from the app bundle and the proving keys downloaded once from `app.omegavault.tech/privacy/keys/` and
checked against fingerprints built into the app. What leaves the phone: the key downloads, and a withdrawal the user
chose to send through the Omega relayer (`relay.omegavault.tech`, public data only). See `privacy-label.md`.

- [ ] Review notes: explain that privacy pools are a non-custodial on-chain feature (the user's own funds, the user's own
      keys, an emergency exit back to the depositing account that no one can block), deposits are screened by the
      pool's approval service before a private withdrawal, and the app sells nothing. Counsel reviews the wording and
      the country list (some regions restrict mixing services; the pools are not one, but reviewers may ask).
- [ ] Demo for the reviewer: deposit the smallest amount (0.001 ETH), back up the notes, emergency exit. A private
      withdrawal works once the approval service has included the deposit (usually minutes).
- [ ] On a real device: first proof on Wi-Fi (the withdraw key is about 76 MB, the Quantum one about 81 MB), proof time
      and memory on an older phone (iPhone with 3 GB, Android with 4 GB), the app sent to the background during a proof
      (the WebView may be killed; the screen shows the error and the proof can be made again), airplane mode during the
      key download (clean error, no partial file kept).
- [ ] Notes backup: share sheet on both platforms (iOS shares the `.omgs` file, Android the text), restore from a file
      made on the website.

