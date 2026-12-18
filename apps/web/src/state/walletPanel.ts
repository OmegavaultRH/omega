/** Which built-in wallet dialog is open (one at a time). Kept apart from the dialogs so any page can open one. */
import { createStore } from '../lib/store.ts';

export type WalletPanel = null | 'choose' | 'create' | 'import' | 'unlock' | 'other';
export const walletPanel = createStore<WalletPanel>(null);
export const openWalletPanel = (p: WalletPanel) => walletPanel.set(p);
/** The "Connect a wallet" popup: Omega Wallet (if set up here) and every browser wallet / WalletConnect found. */
export const openConnectWallet = () => walletPanel.set('other');
