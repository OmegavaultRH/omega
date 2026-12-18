# Pre-submission review checklist

Every box needs evidence: a device recording, a build log, or a test run.

## Build
- [ ] Dev-client builds on a physical iPhone and a physical Android phone
- [ ] Release builds with Hermes; `npm test` logic re-run on device (ML-DSA vectors, Argon2id timing, getRandomValues)
- [ ] Bundle ids, team, signing certs approved (founder)
- [ ] Version / build numbers set; `expo-updates` NOT enabled (no OTA code)

## Platform policy
- [ ] Apple 3.1.5(b) / Play financial-services policy: app is not an exchange, holds no customer funds, no ICO or token sale
- [ ] No in-app purchase needed (no digital goods)
- [ ] Crypto wording checked: no yield, APR, APY or reward promises
- [ ] Demo mode clearly labeled; reviewers can use demo without a wallet (put this in the review notes)
- [ ] Account deletion: not applicable (no accounts); local wipe documented

## Privacy and security
- [ ] Privacy manifest regenerated after prebuild; required-reason APIs checked
- [ ] Data safety form matches `privacy-label.md`
- [ ] Camera and Face ID purpose strings shown only after in-app explanation
- [ ] `allowBackup=false` and `WHEN_UNLOCKED_THIS_DEVICE_ONLY` confirmed on device
- [ ] Screen-capture prevention on recovery and pairing screens confirmed (Android); app-switcher cover (iOS)
- [ ] Universal links / app links: AASA + assetlinks served, `VERIFIED_LINK_HOSTS` set, link tests extended

## Accessibility
- [ ] VoiceOver and TalkBack pass over Core (orbit buttons, lens, text view), review sheet, pairing code
- [ ] Dynamic type / font scale 200 % without clipping on key screens
- [ ] Reduce Motion respected (Core pulse off)
- [ ] Contrast checked for both themes on device
