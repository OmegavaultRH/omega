---
title: Device pairing
section: user
order: 6
summary: Add a second device to a vault with a QR code, without any secret leaving your devices.
status: Live
---

# Device pairing

You can authorize a vault from more than one device. For example, your laptop's browser and another browser.
Each device has its own key. Pairing enrolls the new device's key in the vault.

> Status: Live on the website (Robinhood Chain). The new device can be another browser or the phone app; the browser
> extension is coming soon. A linked phone can also approve or remove devices; on the phone this is coming soon, with
> the app's store release. Until then, use the website for that step.

## How it works

1. On the website, on a device that already opens the vault, go to **Vaults** and press **Show linking code**. It
   shows a QR code and the same code as text.
2. On the new device, choose **Link this browser** (website) or **Scan** (phone), and
   scan the QR or paste the text.
3. The new device creates its own key locally and shows a 6-digit code, a key fingerprint and its answer (a moving
   QR code, and the same answer as text to copy).
4. Bring the answer to the vault device: scan the moving code with the camera, or paste the text.
5. **Both screens now show the same 6-digit code and fingerprint.** Type the code from the new device on the vault
   device. If anything differs, cancel.
6. Enter the vault device's passphrase. Its post-quantum key signs the approval, and you check the review (no Omega
   fee) before your wallet sends it. The new device is active once the network confirms it.

## Safety properties

- **No secret is in the QR code.** It only holds public session data.
- Pairing sessions expire quickly. An old or reused QR code is rejected.
- The pairing is bound to one vault, one network and one session.
- Only an already-enrolled device can approve a new one. A stolen wallet key cannot add a device.

## Removing a device

Open **Vaults** on the website, on a device that is still active. Under **Devices that can approve moves** every key
the vault ever had is listed, read from the vault itself: active, removed, or ended by a recovery. Press **Remove**
next to the device, type this device's passphrase, check the review and let your wallet send it. This device's key
signs the removal (`REVOKE_DEVICE`); your wallet only pays the network fee. Removing a device has no Omega fee.

- The vault never lets you remove its **last** device. The button is switched off and says why: add another device
  first, or use [Recovery](recovery.md), which replaces every device at once.
- You can also remove the device you are using, as long as another one stays active.

- A revoked device cannot authorize new actions.
- A transaction that the device signed **before** revocation may still be pending. OMEGA shows any such pending
  items so you can cancel or let them expire.
- On a revoked device, OMEGA shows **Device revoked** and stops offering vault actions.

## If you lose a device

Revoke it from another device straight away. If you have no other device, use [Recovery](recovery.md).

:::details Technical detail
The QR carries: version, chain id, vault, a single-use pairing session id, a random challenge, an expiry (5 minutes)
and a short fingerprint of the existing device's key. The new device answers (in QR frames) with its own ML-DSA-65
public key and a proof that it holds the matching private key, bound to the challenge. Both screens derive the same
6-digit code from that challenge. The existing device then signs the `ENROLL_DEVICE` vault action with ML-DSA. The
pairing itself grants nothing on chain until that action is confirmed. Source: `packages/crypto/src/pairing.ts`; see
also `docs/architecture.md` (Device pairing) and `docs/key-lifecycle.md`.
:::
