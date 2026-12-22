/**
 * The Omega agent tools in a framework-neutral shape. Every tool comes from the same table as the Omega MCP server
 * (`OMEGA_TOOL_DEFINITIONS` in @omega/mcp): name, description, zod input schema and handler are not copied here.
 *
 * Read-only and unsigned: the tools return quotes, checks and UNSIGNED transactions. The agent's own wallet signs.
 * The local signing tools (agent key, execute, strategies, paid requests) are offered only with `signer: true` AND OMEGA_AGENT_SIGNER=1 in the environment
 * (keys stay on this machine, encrypted).
 *
 * Adapters: `@omega/agent-tools/ai-sdk` (AI SDK `tool()` shape) and `@omega/agent-tools/langchain`
 * (LangChain.js `DynamicStructuredTool`). Any other framework can use `inputSchema` (zod) or `jsonSchema` and `execute`.
 */
import { z } from 'zod';
import {
  createTools,
  formatToolError,
  OMEGA_INSTRUCTIONS,
  omegaToolDefinitions,
  type CreateToolsOptions,
  type OmegaToolHints,
  type OmegaToolKind,
  type OmegaTools,
} from '@omega/mcp';

export { type OmegaToolHints, type OmegaToolKind } from '@omega/mcp';

/** What to tell the model about the tools (put it in the system prompt). Same text as the MCP server's instructions. */
export const OMEGA_AGENT_INSTRUCTIONS: string = OMEGA_INSTRUCTIONS;

/** A refusal or failure of a tool. `message` is safe to show the model and the user (no stack). */
export class OmegaAgentToolError extends Error {
  readonly tool: string;
  constructor(tool: string, message: string) {
    super(message);
    this.name = 'OmegaAgentToolError';
    this.tool = tool;
  }
}

export interface OmegaAgentTool {
  /** Stable tool name, e.g. `omega_swap_quote`. */
  name: string;
  title: string;
  description: string;
  /** `read`, `build` (unsigned transactions), `sign` (local agent key, opt-in) or `local` (reads a file on this machine, opt-in). */
  kind: OmegaToolKind;
  annotations: OmegaToolHints;
  /** zod schema of the input. */
  inputSchema: z.ZodObject<z.ZodRawShape>;
  /** JSON Schema of the input, for frameworks that take JSON Schema. */
  jsonSchema: Record<string, unknown>;
  /** Validates `input` against `inputSchema`, runs the tool and returns its JSON result. Throws OmegaAgentToolError. */
  execute: (input: unknown) => Promise<unknown>;
}

export interface CreateOmegaAgentToolsOptions extends CreateToolsOptions {
  /** Tools to call (default: `createTools(options)` from @omega/mcp). */
  tools?: OmegaTools;
  /** Also offer the local signing tools (agent key, execute, strategies, paid requests) when OMEGA_AGENT_SIGNER=1 enabled the signer. Default false. */
  signer?: boolean;
  /** Only these tools (by name). Unknown names are refused. */
  only?: readonly string[];
  /**
   * Also offer the local tools that read a file on this machine (privacy-pool notes: omega_privacy_notes,
   * omega_privacy_ragequit_build, omega_privacy_withdraw_build). Default false: an app that serves other people must
   * not read files for them.
   */
  local?: boolean;
}

/** The Omega tools, framework-neutral. */
export function createOmegaAgentTools(opts: CreateOmegaAgentToolsOptions = {}): OmegaAgentTool[] {
  const { tools: given, signer, only, local, ...toolOpts } = opts;
  const tools = given ?? createTools(toolOpts);
  const withSigner = signer === true && typeof tools.agentSignerEnabled === 'function' && tools.agentSignerEnabled() === true;
  let defs = omegaToolDefinitions({ signer: withSigner, local: local === true });
  if (only) {
    const offered = new Set(omegaToolDefinitions({ signer: true, local: true }).map((d) => d.name));
    for (const n of only) if (!offered.has(n)) throw new Error(`Unknown Omega tool: ${n}`);
    defs = defs.filter((d) => only.includes(d.name));
  }
  return defs.map((d) => {
    const inputSchema = z.object(d.inputSchema);
    return {
      name: d.name,
      title: d.title,
      description: d.description,
      kind: d.kind,
      annotations: { ...d.annotations },
      inputSchema,
      jsonSchema: z.toJSONSchema(inputSchema, { io: 'input' }) as Record<string, unknown>,
      async execute(input: unknown) {
        const parsed = inputSchema.safeParse(input ?? {});
        if (!parsed.success) throw new OmegaAgentToolError(d.name, `Invalid input for ${d.name}: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ')}`);
        try {
          return await d.run(tools, parsed.data as never);
        } catch (e) {
          throw new OmegaAgentToolError(d.name, formatToolError(e));
        }
      },
    };
  });
}

/**
 * Runs a tool for a model and never throws: the tool's JSON result, or `{ error }` with the reason. Adapters use it so
 * a refusal reaches the model as an answer it can explain to the user, not as an exception that ends the run.
 */
export async function runOmegaTool(tool: OmegaAgentTool, input: unknown): Promise<unknown> {
  try {
    return await tool.execute(input);
  } catch (e) {
    return { error: e instanceof OmegaAgentToolError ? e.message : formatToolError(e) };
  }
}
