/** A Base (8453) indexer instance from infra/env/indexer-base.env.example: the generated Base deployments, one chain. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadEnv, sourcesFromEnv } from './config.ts';

const example = Object.fromEntries(
  readFileSync(new URL('../../../infra/env/indexer-base.env.example', import.meta.url), 'utf8')
    .split('\n')
    .filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
);
const dep = JSON.parse(readFileSync(new URL('../../../contracts/deployments/8453/omega.json', import.meta.url), 'utf8')) as { contracts: Record<string, string>; transactions: { block: number }[] };

describe('Base indexer instance', () => {
  it('indexes the Base fee contracts (privacy fees flush through the privacy fee sink) from the first Base deploy block', () => {
    const e = loadEnv(example);
    expect(e.INDEXER_CHAIN_ID).toBe(8453);
    const s = sourcesFromEnv(e);
    expect(s.every((x) => x.chainId === 8453)).toBe(true);
    const at = (k: string) => s.find((x) => x.address === dep.contracts[k]!.toLowerCase());
    for (const k of ['feeConfig', 'feeCollector', 'paymentsFeeSink', 'privacyFeeSink', 'swapRouter', 'swapFeeAdapter']) expect(at(k), k).toBeDefined();
    expect(at('privacyFeeSink')!.contract).toBe('OmegaFeeSink');
    expect(at('privacyFeeSink')!.startBlock).toBe(BigInt(Math.min(...dep.transactions.map((t) => t.block))));
    expect(BigInt(example.INDEXER_START_BLOCK!)).toBe(at('feeConfig')!.startBlock);
    // No HoodLock on Base.
    expect(s.some((x) => x.kind === 'hoodlock')).toBe(false);
  });
});
