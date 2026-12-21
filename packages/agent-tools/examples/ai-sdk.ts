/**
 * The Omega tools as an AI SDK tool set. This example calls one tool directly, so it runs without a model or an API
 * key. In an app, pass the set as `tools` with the model you use:
 *
 *   import { generateText, stepCountIs } from 'ai';
 *   const { text } = await generateText({
 *     model,                                  // any AI SDK language model
 *     system: OMEGA_AGENT_INSTRUCTIONS,
 *     tools: createOmegaAiSdkTools(),
 *     stopWhen: stepCountIs(5),
 *     prompt: 'What would 0.01 ETH buy in USDG through Omega?',
 *   });
 *
 * Run: node packages/agent-tools/examples/ai-sdk.ts
 */
import { createOmegaAiSdkTools, OMEGA_AGENT_INSTRUCTIONS } from '@omega/agent-tools/ai-sdk';

const tools = createOmegaAiSdkTools(process.env.OMEGA_RPC_URL ? { rpcUrl: process.env.OMEGA_RPC_URL } : {});
console.log(`${Object.keys(tools).length} tools; system prompt starts: ${OMEGA_AGENT_INSTRUCTIONS.split('\n')[0]}`);
// What the AI SDK does when the model calls omega_token_risk: validate with inputSchema, then execute.
console.log(await tools.omega_token_risk!.execute({ token: 'OMEGA' }));
