/**
 * The phone's one holder of vault backup words (src/lib/vaultWords.ts), wired to the built-in wallet. New words live in
 * memory only and are forgotten after 30 minutes, when the screen that made them closes, and when the app locks.
 */
import { PhoneVaultWords } from '../lib/vaultWords';
import { withSecrets, type WalletAuth } from '../wallet/service';

export const vaultWords = new PhoneVaultWords<WalletAuth>({
  now: () => Date.now(),
  walletPhrase: (auth, fn) => withSecrets(auth, (s) => fn(s.mnemonic)),
});

export const forgetVaultWords = () => vaultWords.clear();
