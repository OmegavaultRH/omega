#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createOmegaMcpServer } from './server.ts';

// OMEGA_RPC_URL: your own Robinhood Chain RPC (optional; the public one is used otherwise).
// With OMEGA_AGENT_SIGNER=1 the strategy scheduler runs while this process runs.
const server = createOmegaMcpServer({ ...(process.env.OMEGA_RPC_URL ? { rpcUrl: process.env.OMEGA_RPC_URL } : {}), scheduler: true });
await server.connect(new StdioServerTransport());
