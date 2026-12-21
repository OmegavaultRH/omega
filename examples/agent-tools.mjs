// The OMEGA agent tools for agent frameworks (read-only; no model or API key needed): list them, then run the swap
// quote tool the way a framework would when a model calls it.
//
//   node examples/agent-tools.mjs            quote 0.01 ETH to USDG
//   node examples/agent-tools.mjs 0.5        quote 0.5 ETH
//
// The same tools as the OMEGA MCP server. Adapters: @omegavaultrh/agent-tools/ai-sdk and /langchain.
// Needs Node 20.19 or later. Set OMEGA_RPC_URL to use your own Robinhood Chain RPC instead of the public one.
import { createOmegaAgentTools, runOmegaTool } from '@omegavaultrh/agent-tools';
import { createOmegaAiSdkTools } from '@omegavaultrh/agent-tools/ai-sdk';

const opts = process.env.OMEGA_RPC_URL ? { rpcUrl: process.env.OMEGA_RPC_URL } : {};
const tools = createOmegaAgentTools(opts);
console.log(`${tools.length} tools: ${tools.map((t) => t.name).join(', ')}`);

const quote = tools.find((t) => t.name === 'omega_swap_quote');
const r = await runOmegaTool(quote, { tokenIn: 'ETH', tokenOut: 'USDG', amount: process.argv[2] ?? '0.01' });
if (r.error) console.log(`refused: ${r.error}`);
else console.log(`${r.tokenIn.amount.formatted} -> ${r.tokenOut.expected.formatted} (at least ${r.tokenOut.atLeast.formatted}; Omega fee ${r.omegaFee.amount.formatted}) via ${r.route.join(', ')}`);

// The same tools as an AI SDK tool set, keyed by name.
console.log(`AI SDK tool set: ${Object.keys(createOmegaAiSdkTools(opts)).length} tools`);
