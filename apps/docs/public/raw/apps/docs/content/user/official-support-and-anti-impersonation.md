---
title: Official support and anti-impersonation
section: user
order: 19
summary: How to reach real OMEGA support, what support will never ask, and how to spot fakes.
status: Live
---

# Official support and anti-impersonation

## OMEGA support will never ask for

- Your seed phrase or recovery phrase
- Any private key, device key or recovery key
- Your vault passphrase
- Privacy-pool note secrets or viewing keys
- Remote access to your computer or phone
- A payment, "verification deposit" or "gas to unlock" anything

Anyone asking for these is not OMEGA. Stop and report it.

## Official links registry

| Channel | Official link |
| --- | --- |
| Website | https://omegavault.tech |
| Web app | https://app.omegavault.tech |
| Docs | https://docs.omegavault.tech |
| Public API | `https://api.omegavault.tech/v1` (for example https://api.omegavault.tech/v1/health) |
| Browser extension | The official GitHub release only: https://github.com/OmegavaultRH/omega/releases/tag/extension-v0.1.2. Check the files against its `SHA256SUMS` (see [Browser extension](browser-extension.md)). Chrome Web Store and Firefox Add-ons listings come next and will be added here |
| Source code | https://github.com/OmegavaultRH/omega |
| iOS app | Omega Wallet (`tech.omegavault.app`), being prepared for the App Store. Not in the store yet (see [Omega Wallet app](omega-wallet-app.md)) |
| Android app | Omega Wallet (`tech.omegavault.app`), being prepared for Google Play. Not in the store yet |
| X | https://x.com/OmegaVault_ (@OmegaVault_) |
| Telegram | https://t.me/omegavault |
| Support contact | Telegram, https://t.me/omegavault |
| Security contact | Telegram, https://t.me/omegavault. See [Security contact](../developers/security-contact-and-disclosure.md) |
| Contract address registry | The official Robinhood Chain addresses are listed in [Contracts](../developers/contracts.md) |
| `$OMEGA` token | Live on Robinhood Chain: `0xb08eFB3599B2fab3Df19CeF1009524fd168A8fa4`, also published on [omegavault.tech/token](https://omegavault.tech/token). Every other token named OMEGA is a fake |

This registry is the only source of official links. Any other domain, app, extension or token using the OMEGA name
is not official. Other social accounts, direct messages and search ads are not. The team never messages you first.

## Common scams

- **Fake token sales or airdrops.** OMEGA runs no `$OMEGA` sale or airdrop. Only the address on
  [omegavault.tech/token](https://omegavault.tech/token) is `$OMEGA`; every other token named OMEGA is a fake.
- **Fake support in DMs.** Real support does not message you first.
- **Look-alike sites and extensions.** Check the domain against this registry.
- **"Your vault needs migration, sign here".** Never sign an action you did not start.
- **Fake "security scan" sites** that ask you to connect and approve.

## If you think you have been targeted

1. Do not sign anything else.
2. Review your token approvals and revoke unknown ones (free in OMEGA, gas applies).
3. If a vault device may be compromised, revoke it from another device.
4. Report the impersonation through the official support contact once it is published.

## Contacting support

Use only the support contact in the registry above. You can attach a diagnostic export
([how](troubleshooting.md#diagnostic-export)). Preview it before sending.
