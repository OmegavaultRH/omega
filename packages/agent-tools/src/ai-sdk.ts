/**
 * AI SDK adapter: the Omega tools as an AI SDK tool set (`{ [name]: { description, inputSchema, execute } }`), the
 * shape the AI SDK's `tool()` helper returns (AI SDK 5, 6 and 7; zod 4 schemas). Pass it as `tools` to
 * `generateText` / `streamText` / an agent. Nothing from the `ai` package is imported, so this works with whichever
 * version the app has.
 *
 *   import { createOmegaAiSdkTools } from '@omegavaultrh/agent-tools/ai-sdk';
 *   const tools = createOmegaAiSdkTools();
 *   await generateText({ model, tools, system: OMEGA_AGENT_INSTRUCTIONS, prompt: 'Quote 0.01 ETH to OMEGA' });
 *
 * A refusal or failure is returned to the model as `{ error }` (it is an answer, not a crash).
 */
import type { z } from 'zod';
import { createOmegaAgentTools, runOmegaTool, type CreateOmegaAgentToolsOptions, type OmegaAgentTool } from './index.ts';

export interface OmegaAiSdkTool {
  description: string;
  /** Short display title (AI SDK 6+). */
  title: string;
  inputSchema: z.ZodObject<z.ZodRawShape>;
  execute: (input: Record<string, unknown>) => Promise<unknown>;
}

/** Converts neutral Omega tools to an AI SDK tool set keyed by tool name. */
export function toAiSdkTools(tools: readonly OmegaAgentTool[]): Record<string, OmegaAiSdkTool> {
  const out: Record<string, OmegaAiSdkTool> = {};
  for (const t of tools) {
    out[t.name] = { description: t.description, title: t.title, inputSchema: t.inputSchema, execute: (input) => runOmegaTool(t, input) };
  }
  return out;
}

/** The Omega tools as an AI SDK tool set. Options as for `createOmegaAgentTools`. */
export function createOmegaAiSdkTools(opts: CreateOmegaAgentToolsOptions = {}): Record<string, OmegaAiSdkTool> {
  return toAiSdkTools(createOmegaAgentTools(opts));
}

export { OMEGA_AGENT_INSTRUCTIONS } from './index.ts';
