/**
 * The Omega tools without any framework: list them with their JSON Schema and run one (read-only, Robinhood Chain
 * mainnet; nothing is signed or sent). Run:
 *   node packages/agent-tools/examples/neutral.ts
 * Set OMEGA_RPC_URL to use your own Robinhood Chain RPC.
 */
import { createOmegaAgentTools, OmegaAgentToolError } from '@omega/agent-tools';

const tools = createOmegaAgentTools(process.env.OMEGA_RPC_URL ? { rpcUrl: process.env.OMEGA_RPC_URL } : {});
for (const t of tools) console.log(`${t.name} [${t.kind}]: ${t.title}`);

// Hand `t.jsonSchema` (or the zod `t.inputSchema`) to your framework, and call `t.execute(input)` when the model asks.
const quote = tools.find((t) => t.name === 'omega_swap_quote')!;
console.log(JSON.stringify(quote.jsonSchema, null, 2));
try {
  console.log(await quote.execute({ tokenIn: 'ETH', tokenOut: 'USDG', amount: '0.01' }));
} catch (e) {
  // A refusal (no route, bad input, RPC failure) with a message that is safe to show.
  if (e instanceof OmegaAgentToolError) console.log(`refused: ${e.message}`);
  else throw e;
}
