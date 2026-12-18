/** Shared read queries (keys are namespaced so wallet/session changes can invalidate them). */
import type { Holding } from '@omega/domain';
import { useStore } from '../lib/store.ts';
import { useQuery } from './queryCache.ts';
import { readClient } from './clients.ts';
import { readWalletHoldings } from '../flows/overview.ts';
import { readVault, vaultsStore, vaultVisibleTo, type OnchainVaultState, type VaultRecord } from '../flows/vault.ts';
import { walletController } from '../state/app.ts';

export function useWalletHoldings(chainId: number, account: `0x${string}` | null) {
  return useQuery<Holding[]>(account ? `wallet:holdings:${chainId}:${account.toLowerCase()}` : null, () => readWalletHoldings(readClient(chainId), account!), { refetchMs: 30_000, maxAgeMs: 20_000 });
}

/** Deployed vaults for the chain (local records with an address). */
export function useVaultRecords(chainId: number): VaultRecord[] {
  const account = useStore(walletController().store).account;
  return useStore(vaultsStore).filter((v) => v.chainId === chainId && vaultVisibleTo(v, account));
}

export function useVaultState(v: VaultRecord | undefined) {
  return useQuery<OnchainVaultState | null>(
    v?.address ? `vault:state:${v.chainId}:${v.address}:${v.deviceKeyHash}` : null,
    async () => {
      const s = await readVault(readClient(v!.chainId), v!.address as `0x${string}`, [v!.deviceKeyHash as `0x${string}`]);
      return { data: s, source: readClient(v!.chainId).provider, ...(s ? { block: s.block } : {}) };
    },
    { refetchMs: 15_000, maxAgeMs: 10_000, timeoutMs: 8_000 },
  );
}
