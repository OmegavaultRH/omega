/**
 * LangChain.js adapter: the Omega tools as `DynamicStructuredTool`s (@langchain/core 1.x, an optional peer
 * dependency). Bind them to a chat model or hand them to an agent.
 *
 *   import { createOmegaLangChainTools } from '@omegavaultrh/agent-tools/langchain';
 *   const tools = createOmegaLangChainTools();
 *
 * Each tool returns its JSON result as a string; a refusal or failure is returned as `{"error": ...}` so the model
 * can explain it.
 */
import { DynamicStructuredTool } from '@langchain/core/tools';
import { createOmegaAgentTools, runOmegaTool, type CreateOmegaAgentToolsOptions, type OmegaAgentTool } from './index.ts';

/** Converts neutral Omega tools to LangChain tools. */
export function toLangChainTools(tools: readonly OmegaAgentTool[]): DynamicStructuredTool[] {
  return tools.map(
    (t) =>
      new DynamicStructuredTool({
        name: t.name,
        description: t.description,
        schema: t.inputSchema,
        func: async (input: unknown) => JSON.stringify(await runOmegaTool(t, input)),
      }),
  );
}

/** The Omega tools as LangChain tools. Options as for `createOmegaAgentTools`. */
export function createOmegaLangChainTools(opts: CreateOmegaAgentToolsOptions = {}): DynamicStructuredTool[] {
  return toLangChainTools(createOmegaAgentTools(opts));
}

export { OMEGA_AGENT_INSTRUCTIONS } from './index.ts';
