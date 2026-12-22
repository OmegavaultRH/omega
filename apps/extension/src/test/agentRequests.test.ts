/** Agent requests on Home (v2 agent wallets): offered only where the v2 factory is deployed; jobs of kind agent_wallet. */
import { describe, expect, it } from 'vitest';
import { keccak256 } from 'viem';
import { buildAgentOwnerTx } from '@omega/chain';
import { parseRequest } from '../shared/messages.ts';
import { agentRequestsOffered, openAgentRequests } from '../ui/lib/agentRequests.ts';
import { msg } from './fakeEnv.ts';

const OWNER = '0x1111111111111111111111111111111111111111';
const WALLET = '0x4444444444444444444444444444444444444444';

describe('agent requests', () => {
  it('are offered where the v2 factory is in the deployments file (Robinhood Chain, Base), and elsewhere nothing is searched', async () => {
    expect(agentRequestsOffered(4663)).toBe(true);
    expect(agentRequestsOffered(8453)).toBe(true);
    // Ethereum has a search setting but no v2 factory; 999 is no network at all.
    expect(agentRequestsOffered(1)).toBe(false);
    expect(agentRequestsOffered(999)).toBe(false);
    expect(await openAgentRequests(1, OWNER)).toEqual([]);
    expect(await openAgentRequests(999, OWNER)).toEqual([]);
  });
  it('an approve or reject is a reviewed job of kind agent_wallet to the wallet itself, with no ETH', () => {
    const tx = buildAgentOwnerTx(8453, WALLET, { kind: 'rejectProposal', hash: `0x${'ab'.repeat(32)}` });
    const payload = {
      kind: 'agent_wallet',
      idempotencyKey: 'ag_0123456789abcdef0123',
      material: { chainId: 8453, from: OWNER, to: WALLET, assetId: '8453:native', amountRaw: '0', valueRaw: '0', calldataHash: keccak256(tx.data) },
      tx: { to: WALLET, data: tx.data, value: '0', chainId: 8453 },
      quote: { quoteId: 'agent:1:0x', expiresAt: Date.now() + 60_000, providerId: 'agent-wallet' },
      summary: 'Reject agent request #1',
      display: { amount: 'Nothing moves' },
    };
    expect(() => parseRequest(msg('jobs.create', payload), 'internal')).not.toThrow();
    expect(() => parseRequest(msg('jobs.create', { ...payload, kind: 'agent_wallet_x' }), 'internal')).toThrow();
  });
});
