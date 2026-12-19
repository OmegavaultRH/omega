# App privacy (iOS) and Data safety (Play)

Based on the code in `apps/mobile` on 2026-12-15. Re-check before any submission.

## Data the app collects (sent off the device by OMEGA)
**None.** The app has no analytics SDK, crash reporter, advertising ID or account system. The only OMEGA server it calls is the public read-only API (`api.omegavault.tech`, the "Where the money goes" section), which receives no user data beyond the request itself (IP address).

## Data that leaves the device to third parties at the user's request
| Data | Recipient | Why | Linked to identity? |
| --- | --- | --- | --- |
| Watched address (public) and IP address | Robinhood Chain public RPC (`rpc.mainnet.chain.robinhood.com`) | Read balance, locks, approvals, quotes | Not by OMEGA. The RPC operator can see the IP. |
| Watched address and IP address | Ethereum public RPC (`ethereum-rpc.publicnode.com`) | Bridge tracking and Ethereum-side reads | Not by OMEGA. |
| Amount, tokens, your address as recipient, IP address | Across (`app.across.to`), Relay (`api.relay.link`) | Bridge quotes, only when you press Compare | Not by OMEGA. The provider can see the IP. |
| Amount, tokens, IP address | KyberSwap, ParaSwap | Price comparison on the swap screen | Not by OMEGA. |
| Signed transactions you approved | Robinhood Chain / Ethereum RPC | Broadcast | Public on chain. |
| Diagnostics report (redacted) | Whoever the user picks in the system share sheet | Support | The user chooses. |

On iOS the answer is "Data Not Collected": the RPC calls fetch public chain data on the user's request and OMEGA does not receive it.

## Data stored only on the device
- Encrypted wallet (recovery phrase and keys), sealed with your password (expo-secure-store, this device only).
- Encrypted device-key container and wrapping key (Keychain / Keystore via expo-secure-store, this device only, excluded from backups).
- Settings, the watched address, and the activity list (non-sensitive; amounts hidden by default) in app storage.
- The recovery kit is **not** stored. Only its key hash is.

## Permissions
| Permission | When asked | Purpose text |
| --- | --- | --- |
| Camera (iOS `NSCameraUsageDescription`, Android `CAMERA`) | Only after an explanation screen in Pairing | Read a pairing code from your other device. Frames are not stored. |
| Face ID (`NSFaceIDUsageDescription`) / `USE_BIOMETRIC` | Only if the user turns on "Require biometrics" | Unlock the encrypted device key. |
| Notifications | Not requested (no module shipped) | — |
| Microphone, location, contacts, photos | Never requested. Microphone, external storage and overlay are also explicitly blocked in app.json (Android). | — |

## Play Data safety answers
Read `review-checklist.md` section 3 first: Google counts data the app sends to third-party servers (RPCs, bridge and quote APIs) as collected, so the safer Play answer declares the public wallet address and amounts. Counsel decides; keep this file and the form in sync.

- Data collected: No
- Data shared: No
- Encrypted in transit: Yes (HTTPS RPC)
- Users can request deletion: Yes. "Erase local data" in Settings wipes everything on the device. There is no server data.

## Privacy manifest (iOS)
`app.json` → `ios.privacyManifests`: no tracking, no collected data types, and the required-reason API entries Expo modules need (UserDefaults; file timestamps if required by the module set at build time). Regenerate and verify after `expo prebuild`.
