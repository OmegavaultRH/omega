---
title: Recovery
section: user
order: 7
summary: How vault recovery works, and the real risk of losing access.
status: Live
---

# Recovery

## Read this first: you can lose access

OMEGA cannot recover your vault for you. Nobody can. No email reset, no support ticket, no admin key.

If you lose **every enrolled device** and your **recovery key**, the assets in the vault are lost.

That is the cost of a vault that nobody else can open.

## Your options, from best to worst

1. **Another enrolled device.** Use it to revoke the lost device and pair a new one. See
   [Device pairing](device-pairing.md).
2. **Your recovery key.** Use it to start a time-locked recovery (below).
3. **Neither.** Access is lost.

## How recovery works

> Status: Live on the website (Robinhood Chain). The phone app can also start, cancel and finish a recovery;
> on the phone this is coming soon, with the app's store release.

1. You create a recovery key during vault setup. It is a separate post-quantum key, saved as a kit file locked with
   its own passphrase. Store it offline.
2. To recover, open **Vaults → Recover with your kit** on the website in a new browser. Enter the vault address, the
   kit and its passphrase, and a passphrase for a new key that is made in that browser. The kit signs a recovery
   request naming the new key; you check the review (no Omega fee) and your wallet sends it.
3. A **time lock** starts (the delay you chose, 2 to 90 days). The vault shows the countdown on every device that
   opens it.
4. If the request is yours, wait. When the time is up, press **Finish recovery**. The new key becomes the vault's
   only device; every older device stops working.
5. If the request is not yours, press **Cancel this recovery** on any enrolled device before the time lock ends.
   Someone has your old kit, so replace it straight away (below).

Your classical wallet key alone cannot start or finish recovery.

## Replacing the recovery kit

If the kit is lost, or someone may have seen it or its passphrase, make a new one. On the website, open **Vaults**
on an active device and press **Replace recovery kit**:

1. Choose the waiting time (2 to 90 days) and a new recovery passphrase. A new recovery key is made in a separate
   key session and downloaded as a new kit file.
2. Open that new file again with its passphrase. This proves the file works, and the new key proves to the vault
   that it is real.
3. This device's key signs the change (`ROTATE_RECOVERY`). Check the review and let your wallet send it. No Omega fee.

Once the network confirms it, **the old kit stops working**, and a recovery that was waiting is cancelled. Destroy
the old file and its passphrase note.

## Backing up the recovery key

- Store it offline, in more than one safe place.
- OMEGA helps you **verify** your backup without displaying it again in full.
- Never photograph it into cloud storage, paste it into chat or give it to anyone, including OMEGA support.

## When recovery is unavailable

OMEGA shows **Recovery unavailable** when:

- no recovery key was set up for this vault, or
- the vault is on a network where Omega vaults are not deployed (today only Robinhood Chain has them), or
- a recovery is already pending.

The screen explains which case applies and what you can still do.

:::details Technical detail
Recovery: `initiateRecovery(newDeviceKey)` signed by the recovery key → timelock → `finalizeRecovery`;
any active device can `cancelRecovery` with a PQ signature. The time lock is set per vault, between 2 and 90 days, and only a
vault action can change it. See
`docs/architecture.md` (Recovery) and `docs/key-lifecycle.md`.
:::
