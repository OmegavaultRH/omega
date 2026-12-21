/**
 * The handlers behind omega_strategy_create / _list / _status / _cancel and omega_pay_request (definitions.ts, kind
 * 'sign': offered only when the operator enabled the agent signer, OMEGA_AGENT_SIGNER=1, never by a hosted server).
 * Creating a strategy starts the scheduler in this process if it is not running yet.
 */
import type { Address, PublicClient } from 'viem';
import type { ReadClient } from '@omega/chain';
import { agentWalletFactoryFor } from './agentWallet.ts';
import { createStrategyEngine, type StrategyCreateInput } from './strategies.ts';
import { createLiveMarket, type Market } from './strategyMarket.ts';
import { createPayTool, type HttpFetch, type PayRequestInput } from './x402.ts';

type Env = Record<string, string | undefined>;

export interface StrategyToolOptions {
  env: Env;
  readClientFor: (chainId: number) => ReadClient;
  /** Where quotes are read (default readClientFor). */
  quoteClientFor?: (chainId: number) => ReadClient;
  market?: Market;
  fetch?: HttpFetch;
  now?: () => number;
  receiptTimeoutMs?: number;
  file?: string;
}

export function createStrategyTools(o: StrategyToolOptions) {
  const clientFor = (chainId: number): PublicClient => o.readClientFor(chainId).client;
  const factoryFor = (chainId: number): Address | undefined => agentWalletFactoryFor(chainId, o.env);
  const market = o.market ?? createLiveMarket({ readClientFor: o.readClientFor, ...(o.quoteClientFor ? { quoteClientFor: o.quoteClientFor } : {}), ...(o.now ? { now: o.now } : {}) });
  const engine = createStrategyEngine({ env: o.env, market, clientFor, factoryFor, ...(o.now ? { now: o.now } : {}), ...(o.receiptTimeoutMs ? { receiptTimeoutMs: o.receiptTimeoutMs } : {}), ...(o.file ? { file: o.file } : {}) });
  const pay = createPayTool({ env: o.env, clientFor, factoryFor, store: engine.store, exclusive: engine.exclusive, ...(o.fetch ? { fetch: o.fetch } : {}), ...(o.now ? { now: o.now } : {}), ...(o.receiptTimeoutMs ? { receiptTimeoutMs: o.receiptTimeoutMs } : {}) });
  return {
    strategyCreate: async (i: StrategyCreateInput) => {
      const out = await engine.create(i);
      engine.start();
      return out;
    },
    strategyList: async () => engine.list(),
    strategyStatus: async (i: { id: string }) => engine.status(i.id),
    strategyCancel: async (i: { id: string }) => engine.cancel(i.id),
    strategyScheduler: engine,
    payRequest: (i: PayRequestInput) => pay.payRequest(i),
  };
}

export type StrategyTools = ReturnType<typeof createStrategyTools>;
