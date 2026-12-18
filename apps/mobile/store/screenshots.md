# Store screenshot list

Store screenshots must come from **real device or simulator builds**. The images in `../shots/` are a **web preview of the RN screens** and must not be uploaded.

Sizes: iPhone 6.9" (1320×2868) and 6.5" (1284×2778); Android phone (1080×1920 minimum). Every screenshot that shows numbers uses **demo mode** with the DEMO stamp visible, plus a caption saying "Demo data".

| # | Screen | Route / state | Caption |
| --- | --- | --- | --- |
| 1 | Core, demo | `/?scenario=demo` | Your vault and wallet, printed apart. Demo data. |
| 2 | Core, pending | `/?scenario=pending` | Pending stays hatched until the chain says final. |
| 3 | Core, final + proof | `/?scenario=final&proof=1` | Final means final: block and source. |
| 4 | Transaction review | `/send?demo=1&step=review` | Read every field before you sign. |
| 5 | Clipboard / look-alike check | `/send?demo=1&step=recipient&poison=1` | Catches pasted look-alike addresses. |
| 6 | Pairing code | `/pair/show?demo=1` | Same 6 digits on both screens. |
| 7 | Recovery kit | `/vault/recovery` | A separate recovery key, made on your phone. |
| 8 | Approvals / risk | `/risk?id=f1` (demo) | See unlimited approvals; prepare a revoke. |

Not allowed in store art: unlabeled balances, "quantum-proof", padlock clip-art, purple neon, glass effects.
