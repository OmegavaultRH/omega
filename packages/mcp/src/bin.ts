#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createOmegaMcpServer } from './server.ts';

// OMEGA_RPC_URL: your own Robinhood Chain RPC (optional; the public one is used otherwise).
const server = createOmegaMcpServer(process.env.OMEGA_RPC_URL ? { rpcUrl: process.env.OMEGA_RPC_URL } : {});
await server.connect(new StdioServerTransport());
