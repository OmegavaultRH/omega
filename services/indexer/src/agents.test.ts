/** Agent wallet indexing: factory sources from the deployments file, v2 wallet discovery, the env switch, the ABIs. */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseAbi, toEventSelector, type Abi, type AbiEvent, type Hex } from 'viem';
import { AGENT_FACTORY_DEPLOY_BLOCK, OMEGA_DEPLOYMENTS, type DeploymentsFile } from '@omega/chain';
import { openDb } from './db.ts';
import { runIndexer } from './indexer.ts';
import { queryEvents, sourceHeads } from './store.ts';
import { agentFactorySources, agentWalletSources, loadEnv, sourcesForRun, sourcesFromEnv } from './config.ts';
import { AGENT_ABIS } from './abi/agents.ts';
import { FakeChain } from './testing/fakeChain.ts';

const addr = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Hex;
const h32 = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;
const A = (x: unknown) => x as Abi;

describe('agent wallet ABIs', () => {
  it('match the event signatures in contracts/src/agents', () => {
    const src = (f: string) => readFileSync(new URL(`../../../contracts/src/agents/${f}.sol`, import.meta.url), 'utf8');
    const solidity = (file: string, name: string) => {
      const m = new RegExp(`event ${name}\\(([^)]*)\\);`).exec(src(file));
      if (!m) throw new Error(`${name} not in ${file}`);
      const types = m[1]!.split(',').map((p) => p.trim().split(/\s+/)[0]!.replace(/^Call\[\]$/, '(address,uint256,bytes)[]'));
      return `${name}(${types.join(',')})`;
    };
    const files = { OmegaAgentWalletFactory: 'OmegaAgentWalletFactory', OmegaAgentWalletFactoryV2: 'OmegaAgentWalletFactoryV2', OmegaAgentWalletV2: 'OmegaAgentWalletV2' } as const;
    let n = 0;
    for (const [c, abi] of Object.entries(AGENT_ABIS)) {
      for (const ev of (abi as unknown as Abi).filter((x): x is AbiEvent => x.type === 'event')) {
        expect(toEventSelector(ev), `${c}.${ev.name}`).toBe(toEventSelector(solidity(files[c as keyof typeof files], ev.name)));
        n++;
      }
    }
    expect(n).toBe(8);
  });
});

describe('agent wallet factory sources', () => {
  it('come from the generated deployments, each from its own deployment block, kind agents', () => {
    for (const chainId of [4663, 8453]) {
      const f = OMEGA_DEPLOYMENTS[chainId]!;
      const s = agentFactorySources(f);
      const v1 = s.find((x) => x.contract === 'OmegaAgentWalletFactory')!;
      expect(v1.address).toBe(f.contracts.agentWalletFactory!.toLowerCase());
      expect(v1.kind).toBe('agents');
      const tx = f.transactions.find((t) => t.contractAddress?.toLowerCase() === v1.address);
      expect(v1.startBlock).toBe(tx ? BigInt(tx.block) : AGENT_FACTORY_DEPLOY_BLOCK[chainId]);
      // v2 only once its factory is in the deployments file.
      expect(s.some((x) => x.contract === 'OmegaAgentWalletFactoryV2')).toBe(!!f.contracts.agentWalletFactoryV2);
    }
    expect(agentFactorySources(OMEGA_DEPLOYMENTS[8453]!).find((x) => x.contract === 'OmegaAgentWalletFactory')!.startBlock).toBe(73_389_600n);
    expect(agentFactorySources(OMEGA_DEPLOYMENTS[4663]!).find((x) => x.contract === 'OmegaAgentWalletFactory')!.startBlock).toBe(143_437_179n);
  });

  it('INDEXER_INDEX_AGENT_WALLETS (default true) turns them on and off; other sources are unchanged', () => {
    const on = sourcesFromEnv(loadEnv({ INDEXER_CHAIN_ID: '8453' }));
    const off = sourcesFromEnv(loadEnv({ INDEXER_CHAIN_ID: '8453', INDEXER_INDEX_AGENT_WALLETS: 'false' }));
    expect(on.filter((s) => s.kind === 'agents').length).toBeGreaterThan(0);
    expect(off.some((s) => s.kind === 'agents')).toBe(false);
    expect(on.filter((s) => s.kind !== 'agents')).toEqual(off);
    expect(() => loadEnv({ INDEXER_INDEX_AGENT_WALLETS: 'yes' })).toThrow();
  });
});

describe('v2 agent wallet discovery', () => {
  it('indexes every wallet a v2 factory created from its creation block: requests and notes; v1 wallets and other events are not stored', async () => {
    const F1 = addr(0xf1), F2 = addr(0xf2), W2 = addr(0x2222), W1 = addr(0x1111), OWNER = addr(0x0a), AGENT = addr(0xa9);
    const dir = mkdtempSync(join(tmpdir(), 'omega-agents-'));
    const file = join(dir, 'omega.json');
    const dep: DeploymentsFile = {
      format: 'omega-deployments/1', chainId: 31337, deployer: addr(0xde9), planHash: h32(1), configSha256: h32(2), deployedAt: '2026-12-21T00:00:00Z',
      contracts: { agentWalletFactory: F1, agentWalletFactoryV2: F2 },
      transactions: [
        { step: 1, nonce: 0, hash: h32(3), block: 2, label: 'v1', contractAddress: F1 },
        { step: 1, nonce: 1, hash: h32(4), block: 3, label: 'v2', contractAddress: F2 },
      ],
    };
    writeFileSync(file, JSON.stringify(dep));
    const env = loadEnv({ INDEXER_CHAIN_ID: '31337', INDEXER_OMEGA_DEPLOYMENTS: file });
    const db = openDb(':memory:');
    const chain = new FakeChain(31337);
    const W = A(AGENT_ABIS.OmegaAgentWalletV2);
    const extra = A(parseAbi(['event Executed(address indexed agent, uint256 calls, bytes32 callsHash)']));
    chain.mine(4);
    chain.mineWithLogs([
      { address: W1, abi: W, eventName: 'NoteSet', args: { note: 5n, allowed: true } },
      { address: F1, abi: A(AGENT_ABIS.OmegaAgentWalletFactory), eventName: 'WalletCreated', args: { wallet: W1, owner: OWNER, salt: h32(5), policyHash: h32(6) } },
      // Initializer events come before WalletCreated in the same transaction (same block).
      { address: W2, abi: W, eventName: 'NoteSet', args: { note: 7n, allowed: true } },
      { address: F2, abi: A(AGENT_ABIS.OmegaAgentWalletFactoryV2), eventName: 'WalletCreated', args: { wallet: W2, owner: OWNER, salt: h32(7), policyHash: h32(8) } },
    ]);
    const created = chain.head;
    chain.mineWithLogs([
      { address: W2, abi: W, eventName: 'Proposed', args: { hash: h32(0x91), agent: AGENT, id: 1n, expiresAt: 1_800_000_000n, calls: [{ target: addr(0x70), value: 0n, data: '0xa9059cbb' }] } },
      { address: W2, abi: extra, eventName: 'Executed', args: { agent: AGENT, calls: 1n, callsHash: h32(9) } },
      { address: W2, abi: W, eventName: 'NoteUsed', args: { note: 7n } },
    ]);
    chain.mineWithLogs([{ address: W2, abi: W, eventName: 'ProposalApproved', args: { hash: h32(0x91), agent: AGENT } }]);
    chain.mine(2);
    const run = () => runIndexer({ db, rpc: chain, chainId: 31337, sources: sourcesForRun(env, db), cutoff: 'latest' });
    await run();
    expect(queryEvents(db, { chainId: 31337, contract: 'OmegaAgentWalletV2' })).toHaveLength(0);
    expect(agentWalletSources(db, 31337, [F2]).map((s) => [s.address, s.startBlock])).toEqual([[W2, created]]);
    await run(); // discovers W2 and backfills it from its creation block
    const evs = queryEvents<Record<string, unknown>>(db, { chainId: 31337, contract: 'OmegaAgentWalletV2' });
    expect(evs.map((e) => e.name)).toEqual(['NoteSet', 'Proposed', 'NoteUsed', 'ProposalApproved']);
    expect(evs.every((e) => e.address === W2)).toBe(true);
    expect(evs[1]!.args).toMatchObject({ hash: h32(0x91), agent: AGENT, id: '1', expiresAt: '1800000000' });
    const heads = sourceHeads(db).filter((s) => s.kind === 'agents');
    expect(heads.map((s) => s.contract).sort()).toEqual(['OmegaAgentWalletFactory', 'OmegaAgentWalletFactoryV2', 'OmegaAgentWalletV2']);
    expect(heads.find((s) => s.contract === 'OmegaAgentWalletV2')!.startBlock).toBe(created);
    // Off: no wallet sources are added (the factories are not indexed either).
    expect(sourcesForRun(loadEnv({ INDEXER_CHAIN_ID: '31337', INDEXER_OMEGA_DEPLOYMENTS: file, INDEXER_INDEX_AGENT_WALLETS: 'false' }), db).some((s) => s.kind === 'agents')).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });
});
