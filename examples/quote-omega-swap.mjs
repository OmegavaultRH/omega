// Quote a swap through the Omega swap contract on Robinhood Chain mainnet, with the Omega fee it charges
// (read-only: nothing is signed or sent).
//
//   node examples/quote-omega-swap.mjs           quote 0.01 ETH -> USDG
//   node examples/quote-omega-swap.mjs 0.5       quote 0.5 ETH -> USDG
//
// Needs Node 20.19 or later. Set OMEGA_RPC_URL to use your own Robinhood Chain RPC instead of the public one.
import { createOmegaSdk } from '@omegavaultrh/sdk';
import { formatBps, quoteAnyTokenRoute, readUniversalFeeBps, universalAdapterFor, UNISWAP_V3_DEPLOYMENTS, USDG_4663 } from '@omegavaultrh/chain';
import { formatUnits, parseUnits } from '@omegavaultrh/domain';

const CHAIN_ID = 4663; // Robinhood Chain mainnet
const sdk = createOmegaSdk({ chainId: CHAIN_ID, ...(process.env.OMEGA_RPC_URL ? { rpcUrl: process.env.OMEGA_RPC_URL } : {}) });
const rc = sdk.readClient;

const WETH = UNISWAP_V3_DEPLOYMENTS[CHAIN_ID].weth;
const amountIn = parseUnits(process.argv[2] ?? '0.01', 18);

// The Omega swap contract and the fee rate it binds for this pair right now (from the governed fee table).
const adapter = universalAdapterFor(CHAIN_ID);
if (!adapter) throw new Error('The Omega swap contract is not deployed on this chain.');
const feeBps = await readUniversalFeeBps(rc, adapter, WETH, USDG_4663);

// Best route over Uniswap v2, v3 and v4 (and the Pons curve when it applies), with 0.5% slippage.
const route = await quoteAnyTokenRoute(rc, { tokenIn: WETH, tokenOut: USDG_4663, amountIn, slippageBps: 50, feeBps });
const feeDecimals = route.feeToken.toLowerCase() === USDG_4663 ? 6 : 18;

console.log(`Omega swap contract: ${adapter}`);
console.log(`Route: ${route.legLabels.join(' then ')} (${route.venues.join(', ')})`);
console.log(`You pay: ${formatUnits(amountIn, 18)} ETH`);
console.log(`Omega fee: ${formatBps(route.feeBps)} = ${formatUnits(route.feeAmount, feeDecimals)} ${feeDecimals === 6 ? 'USDG' : 'ETH'}, taken on the ${route.feeSide} side`);
console.log(`You get about: ${formatUnits(route.expectedOut, 6)} USDG (at least ${formatUnits(route.minAmountOut, 6)})`);
console.log(`Price impact: ${route.priceImpactBps === null ? 'unknown' : formatBps(route.priceImpactBps)}; executable now: ${route.executable}; block ${route.blockNumber}`);
