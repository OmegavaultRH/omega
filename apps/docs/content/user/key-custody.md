---
title: Key custody
section: user
order: 5
summary: Who holds which key, where it is stored, and what OMEGA never sees.
status: Live
---

# Key custody

OMEGA is non-custodial. You hold every key that can move your funds. OMEGA's team and servers hold none.

## The keys involved

| Key | Who creates it | Where it lives | What it can do |
| --- | --- | --- | --- |
| Your wallet key (seed phrase) | Your wallet app | Inside your wallet. OMEGA never sees it | Sign ordinary transactions, deposits and gas payments |
| Device key (ML-DSA) | Each OMEGA device, locally | Encrypted on that device only | Authorize vault actions |
| Recovery key (ML-DSA) | You, during setup | Offline, kept by you | Start a time-locked recovery to enroll a new device |

## Rules OMEGA follows

- Device keys are generated on the device with a secure random source.
- They are stored encrypted. You unlock them with a passphrase or your OS security (for example biometrics on
  mobile).
- They are never uploaded, never synced in plain text, never written to logs and never put in a QR code.
- Each device has its **own** key. Adding a device means enrolling a new key, not copying an old one.
  See [Device pairing](device-pairing.md).
- OMEGA support will never ask for any of these keys. See
  [Official support](official-support-and-anti-impersonation.md).

## Locking

Keys stay locked until you unlock them for an action. When locked, nothing can sign. You can lock manually at any
time. If an action needs a signature while keys are locked, OMEGA shows **Keys locked** and asks you to unlock.

## What this means for you

- If you lose a device and have no other device or recovery key, you lose access to the vault. See
  [Recovery](recovery.md).
- If malware controls your unlocked device, it could ask for signatures. Review every confirmation screen.
- Your wallet's security is still your wallet's job. OMEGA does not make your wallet stronger.

:::details Technical detail
- Client cryptography: `@noble/post-quantum` (ML-DSA, ML-KEM), `@noble/hashes`, `@noble/ciphers`. These libraries
  are maintained and ship NIST test vectors.
- Key container format, encryption parameters, rotation and revocation: `docs/key-lifecycle.md`.
:::
