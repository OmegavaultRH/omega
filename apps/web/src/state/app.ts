/** App singletons wired together (browser runtime). Tests construct their own instances. */
import { queryCache } from '../data/queryCache.ts';
import { jobs } from '../jobs/jobStore.ts';
import { createWalletController, type WalletController } from '../wallet/walletController.ts';
import { walletConnectWallet } from '../wallet/walletConnect.ts';
import { builtinWallet } from '../wallet/builtin/index.ts';

let wallet: WalletController | undefined;
export function walletController(): WalletController {
  // The built-in Omega Wallet is always offered (wallet/builtin); WalletConnect only with a real project id.
  wallet ??= createWalletController({
    jobs: jobs(),
    cache: queryCache,
    ...(typeof window !== 'undefined' ? { extraWallets: [builtinWallet().discovered(), ...[walletConnectWallet()].filter((w) => !!w)] } : {}),
  });
  return wallet;
}
