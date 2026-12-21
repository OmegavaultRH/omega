/**
 * The Omega tools as LangChain.js tools (needs @langchain/core). This example invokes one tool directly, so it runs
 * without a model. In an app, bind them to the chat model you use, or give them to an agent:
 *
 *   const modelWithTools = chatModel.bindTools(createOmegaLangChainTools());
 *
 * Run: node packages/agent-tools/examples/langchain.ts
 */
import { createOmegaLangChainTools } from '@omega/agent-tools/langchain';

const tools = createOmegaLangChainTools(process.env.OMEGA_RPC_URL ? { rpcUrl: process.env.OMEGA_RPC_URL } : {});
console.log(tools.map((t) => t.name).join(', '));
const info = tools.find((t) => t.name === 'omega_token_info')!;
console.log(await info.invoke({ token: 'USDG' }));
