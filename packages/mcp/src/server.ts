import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createTools, OMEGA_MCP_VERSION, type OmegaTools } from './tools.ts';
import { formatToolError, HOSTED_INSTRUCTIONS, OMEGA_INSTRUCTIONS, omegaToolDefinitions, SIGNER_INSTRUCTIONS } from './definitions.ts';

export interface OmegaMcpServerOptions {
  rpcUrl?: string;
  tools?: OmegaTools;
  /** Offer the two local signing tools (default: whether OMEGA_AGENT_SIGNER=1 enabled them in `tools`). */
  signer?: boolean;
  /**
   * A server reached over the network (the hosted HTTP server). Never offers a signing tool, whatever `signer` or the
   * environment say: keys stay on the user's machine.
   */
  hosted?: boolean;
  /** Start the strategy scheduler when the signer is on (the stdio binary does; tests do not). */
  scheduler?: boolean;
}

export function createOmegaMcpServer(opts: OmegaMcpServerOptions = {}) {
  const tools = opts.tools ?? createTools(opts);
  const signer = opts.hosted === true ? false : (opts.signer ?? (typeof tools.agentSignerEnabled === 'function' && tools.agentSignerEnabled() === true));
  const instructions = OMEGA_INSTRUCTIONS + (opts.hosted === true ? HOSTED_INSTRUCTIONS : signer ? SIGNER_INSTRUCTIONS : '');
  const server = new McpServer({ name: 'omega', version: OMEGA_MCP_VERSION }, { instructions });
  if (signer && opts.scheduler === true) tools.strategyScheduler?.start();

  for (const d of omegaToolDefinitions({ signer, hosted: opts.hosted === true })) {
    server.registerTool(d.name, { title: d.title, description: d.description, inputSchema: d.inputSchema, annotations: d.annotations }, async (input: Record<string, unknown>) => {
      try {
        const out = await d.run(tools, input as never);
        return { content: [{ type: 'text' as const, text: JSON.stringify(out, null, 2) }] };
      } catch (e) {
        return { isError: true, content: [{ type: 'text' as const, text: formatToolError(e) }] };
      }
    });
  }
  return server;
}
