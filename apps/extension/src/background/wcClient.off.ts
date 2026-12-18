/**
 * Stand-in for wcClient.ts in builds without a WalletConnect project id (scripts/build.mjs). Never called: the
 * service reports WalletConnect as unavailable ("Coming soon") before it would use a factory.
 */
import type { WcFactory } from './wc.ts';

export const createWcClient: WcFactory | undefined = undefined;
