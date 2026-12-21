# @omegavaultrh/agent-tools

The OMEGA agent tools for TypeScript agent frameworks. The same tools as the OMEGA MCP server
([@omegavaultrh/mcp](https://www.npmjs.com/package/@omegavaultrh/mcp)): swaps through the Omega swap contract, Across
bridging, checked sends and stealth sends, approval scans and revokes, HoodLock, vault and agent wallet reads, token
risk checks and transaction checks on Robinhood Chain. The definitions (names, descriptions, zod input schemas and
handlers) come from `@omegavaultrh/mcp` itself, so both always offer the same tools.

**Read-only and unsigned.** The tools return quotes, checks and unsigned transactions. The agent's own wallet signs and
sends them; OMEGA never holds keys.

```sh
npm install @omegavaultrh/agent-tools
```

Needs Node 20.19 or later. Pass `{ rpcUrl }` to use your own Robinhood Chain RPC instead of the public one.

## Framework-neutral

```ts
import { createOmegaAgentTools, OMEGA_AGENT_INSTRUCTIONS } from '@omegavaultrh/agent-tools';

const tools = createOmegaAgentTools();
// Each tool: name, title, description, kind ('read' | 'build' | 'sign'), inputSchema (zod), jsonSchema, execute(input)
const quote = tools.find((t) => t.name === 'omega_swap_quote')!;
console.log(await quote.execute({ tokenIn: 'ETH', tokenOut: 'USDG', amount: '0.01' }));
```

`execute` validates the input against the schema first and throws `OmegaAgentToolError` (a message that is safe to show)
on a refusal or failure. `runOmegaTool(tool, input)` never throws: it returns the result or `{ error }`, which is what
the adapters below hand back to the model. Put `OMEGA_AGENT_INSTRUCTIONS` in the system prompt.

Options: `rpcUrl`, `baseRpcUrl`, `only: ['omega_swap_quote', ...]` to offer a subset.

## AI SDK

```ts
import { generateText, stepCountIs } from 'ai';
import { createOmegaAiSdkTools, OMEGA_AGENT_INSTRUCTIONS } from '@omegavaultrh/agent-tools/ai-sdk';

const { text } = await generateText({
  model, // any AI SDK language model
  system: OMEGA_AGENT_INSTRUCTIONS,
  tools: createOmegaAiSdkTools(),
  stopWhen: stepCountIs(5),
  prompt: 'What would 0.01 ETH buy in USDG through Omega?',
});
```

The tool set has the shape the AI SDK's `tool()` helper returns (`description`, zod `inputSchema`, `execute`), for
AI SDK 5, 6 and 7. It imports nothing from `ai`.

## LangChain.js

```ts
import { createOmegaLangChainTools } from '@omegavaultrh/agent-tools/langchain';

const tools = createOmegaLangChainTools(); // DynamicStructuredTool[]
const modelWithTools = chatModel.bindTools(tools);
```

Needs `@langchain/core` 1.x (an optional peer dependency: install it yourself). Each tool returns its JSON result as a
string.

## Signing

The two tools that sign with an agent's own local key (`omega_agent_key_create`, `omega_agent_execute`) are left out
unless you pass `signer: true` **and** the environment has `OMEGA_AGENT_SIGNER=1` and `OMEGA_AGENT_PASSPHRASE` (see the
`@omegavaultrh/mcp` README). Keys are kept encrypted on the machine the agent runs on and never appear in a tool result.

## Examples

`examples/neutral.ts`, `examples/ai-sdk.ts`, `examples/langchain.ts` in the repository (read-only; no model or API key
needed).

Docs: https://docs.omegavault.tech/developers/agents
