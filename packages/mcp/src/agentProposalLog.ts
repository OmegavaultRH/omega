/**
 * The requests this machine's agent key made (v2 agent wallets, `propose`): one JSON file next to the agent keystore
 * (OMEGA_AGENT_PROPOSALS_FILE, default ~/.omega-agent/proposals.json), mode 600, written atomically (temp file +
 * rename). Public data only: chain, wallet, request hash, id and the transaction that made it. Its use: the request's
 * calls are read back from that transaction's receipt (every RPC answers receipts, also Base's public one, which
 * refuses event searches), so the agent can always check its own requests. Read only while the local signer is on.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { getAddress, type Address, type Hex } from 'viem';
import { keystoreDir } from './agentSigner.ts';

type Env = Record<string, string | undefined>;

export interface ProposalRecord {
  chainId: number;
  wallet: Address;
  hash: Hex;
  id: string;
  txHash: Hex;
  agent: Address;
  expiresAt: number;
  at: number;
}

/** Most records kept (oldest dropped first). */
const MAX_RECORDS = 500;

export function proposalLogFile(env: Env = process.env): string {
  return env.OMEGA_AGENT_PROPOSALS_FILE || path.join(path.dirname(keystoreDir(env)), 'proposals.json');
}

const H32 = /^0x[0-9a-f]{64}$/;
const ADDR = /^0x[0-9a-fA-F]{40}$/;

function valid(r: unknown): r is ProposalRecord {
  const x = r as ProposalRecord;
  return !!x && Number.isInteger(x.chainId) && ADDR.test(x.wallet) && H32.test(x.hash) && H32.test(x.txHash) && ADDR.test(x.agent) && /^\d{1,20}$/.test(x.id) && Number.isFinite(x.expiresAt) && Number.isFinite(x.at);
}

export function readProposalLog(env: Env = process.env): ProposalRecord[] {
  const f = proposalLogFile(env);
  if (!existsSync(f)) return [];
  try {
    const j = JSON.parse(readFileSync(f, 'utf8')) as { proposals?: unknown[] };
    return (j.proposals ?? []).filter(valid).map((r) => ({ ...r, wallet: getAddress(r.wallet), agent: getAddress(r.agent) }));
  } catch {
    return [];
  }
}

export function recordProposal(r: ProposalRecord, env: Env = process.env): void {
  const f = proposalLogFile(env);
  mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
  const all = readProposalLog(env).filter((x) => !(x.chainId === r.chainId && x.hash === r.hash));
  all.push({ ...r, hash: r.hash.toLowerCase() as Hex, txHash: r.txHash.toLowerCase() as Hex });
  const tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 1, proposals: all.slice(-MAX_RECORDS) }, null, 2), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, f);
}

/** Transactions of recorded requests on `wallet` (optionally only `hash`). */
export function recordedProposalTxs(env: Env, chainId: number, wallet: Address, hash?: Hex): Hex[] {
  return readProposalLog(env)
    .filter((r) => r.chainId === chainId && r.wallet.toLowerCase() === wallet.toLowerCase() && (!hash || r.hash === hash.toLowerCase()))
    .map((r) => r.txHash);
}
