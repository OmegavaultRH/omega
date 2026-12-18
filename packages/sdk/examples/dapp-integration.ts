/**
 * dApp integration: capability discovery, unsupported-network detection, quote → build → simulate → analyze.
 * Read-only: it never signs or sends. Run:
 *   node packages/sdk/examples/dapp-integration.ts
 */
import { createOmegaSdk, detectNetwork, discoverCapabilities } from '@omega/sdk';
import { formatUnits } from '@omega/domain';

// 1. Unsupported networks are detected, not assumed.
for (const id of [1, 4663, 46630]) {
  const n = detectNetwork(id, 'write');
  console.log(`chain ${id} write:`, n.supported ? 'allowed' : `not allowed (${n.reason})`);
}
const caps = discoverCapabilities(4663);
console.log('capabilities 4663:', { reads: caps.reads, writes: caps.writes, live: caps.features.filter((f) => f.availability === 'Live').map((f) => f.id) });

// 2. Quote a public swap on Uniswap v3 and analyze the transaction we would ask the wallet to sign.
const sdk = createOmegaSdk({ chainId: 4663 });
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as const;
const user = '0x000000000000000000000000000000000000dEaD' as const; // placeholder address, read-only demo
try {
  const { quote, best } = await sdk.tx.quoteSwap({ tokenIn: { address: 'native', symbol: 'ETH', decimals: 18 }, tokenOut: { address: USDG, symbol: 'USDG', decimals: 6 }, amountIn: 10n ** 16n, recipient: user, slippageBps: 50 });
  console.log(`quote: 0.01 ETH → ${formatUnits(quote.expectedAmountOut, 6)} USDG (min ${formatUnits(quote.minimumReceived, 6)}), fee tier ${best.fee}, expires in ${Math.round((quote.expiresAt - Date.now()) / 1000)} s`);
  const tx = sdk.tx.buildSwap(quote, best.fee);
  const report = await sdk.security.analyze({ from: user, to: tx.to, data: tx.data, value: tx.value }, { intent: { kind: 'swap', recipient: user }, contractInfo: (a) => (a === tx.to ? { verification: 'verified', name: 'SwapRouter02' } : undefined) });
  console.log(`analysis: ${report.verdictText}${report.caveat ? ` — ${report.caveat}` : ''}`);
  for (const f of report.findings) console.log(` - [${f.severity}/${f.basis}] ${f.title}`);
  console.log('Not sent: mainnet is read-only for OMEGA. A real dApp passes tx to the user wallet via sdk.tx.sendWithWallet after review.');
} catch (e) {
  console.error('failed:', (e as Error).message);
  process.exitCode = 1;
}
