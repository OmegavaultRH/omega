/**
 * Local state for agent strategies and paid requests: one JSON file next to the agent keystore
 * (OMEGA_AGENT_STRATEGY_FILE, default ~/.omega-agent/strategies.json), mode 600, written atomically (temp file +
 * rename). It holds parameters, progress, transaction hashes and the signed bytes of a transaction that may not have
 * been mined yet (public once broadcast; never a key). No secrets.
 *
 * Every change re-reads the file and writes it back in one synchronous step, so a tool call and the scheduler never
 * overwrite each other's changes within one process. Only one process runs the scheduler for a file (a pid lock).
 */
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Address, Hex } from 'viem';
import { keystoreDir } from './agentSigner.ts';

type Env = Record<string, string | undefined>;

export type StrategyKind = 'dca' | 'limit' | 'rebalance';
export type StrategyStatus = 'active' | 'done' | 'expired' | 'cancelled' | 'error';

/** A transaction signed for a run, recorded before it is broadcast. */
export interface PendingTx {
  run: number;
  hash: Hex;
  raw: Hex;
  nonce: number;
  agent: Address;
  signedAt: number;
  checkAt: number;
  sell: string;
  buy: string;
  amountIn: string;
  expectedOut: string;
  minOut: string;
}

export interface RunRecord {
  run: number;
  at: number;
  result: 'success' | 'reverted' | 'refused' | 'dropped' | 'skipped';
  hash?: Hex;
  sell?: string;
  buy?: string;
  amountIn?: string;
  minOut?: string;
  gasUsed?: string;
  reason?: string;
}

export interface DcaParams {
  sell: string;
  buy: string;
  amountPerRun: string;
  everyMinutes: number;
  totalAmount?: string;
  maxRuns?: number;
  endAt?: number;
  slippageBps: number;
}
export interface LimitParams {
  sell: string;
  buy: string;
  amount: string;
  /** Units of `buy` per 1 `sell`, decimal. */
  minPrice: string;
  expiresAt: number;
  checkEveryMinutes: number;
  slippageBps: number;
}
export interface RebalanceParams {
  assets: string[];
  /** Basis points per asset, summing to 10000. */
  targetBps: number[];
  bandBps: number;
  everyMinutes: number;
  /** Smallest trade worth making, in the chain's dollar token (decimal). */
  minTrade: string;
  slippageBps: number;
  endAt?: number;
}

export interface Strategy {
  id: string;
  kind: StrategyKind;
  chainId: number;
  wallet: Address;
  agent: Address;
  status: StrategyStatus;
  createdAt: number;
  params: DcaParams | LimitParams | RebalanceParams;
  nextRunAt: number;
  runs: number;
  /** Sum of successful inputs (raw units of `sell`; DCA and limit). */
  spent: string;
  failures: number;
  lastError?: string;
  lastCheck?: { at: number; note: string };
  pending?: PendingTx;
  history: RunRecord[];
  endedAt?: number;
  endReason?: string;
}

export interface PaymentRecord {
  key: string;
  url: string;
  chainId: number;
  wallet: Address;
  agent: Address;
  payTo: Address;
  asset: Address;
  amount: string;
  status: 'signed' | 'paid' | 'accepted' | 'failed';
  hash: Hex;
  raw?: Hex;
  nonce: number;
  at: number;
  reason?: string;
  /** How it pays: a direct transfer (default, older records) or a registered EIP-3009 authorization (`hash` is the
   *  registration transaction, `digest` what the wallet's isValidSignature accepts). */
  method?: 'direct-transfer' | 'eip3009';
  digest?: Hex;
  authorization?: { validAfter: string; validBefore: string; nonce: Hex };
}

export interface StoreState {
  version: 1;
  strategies: Strategy[];
  payments: PaymentRecord[];
}

export const MAX_HISTORY = 50;
export const MAX_PAYMENTS = 200;

export function strategyFile(env: Env = process.env): string {
  return env.OMEGA_AGENT_STRATEGY_FILE || path.join(path.dirname(keystoreDir(env)), 'strategies.json');
}

const empty = (): StoreState => ({ version: 1, strategies: [], payments: [] });

export class StrategyStore {
  readonly file: string;
  constructor(file: string) {
    this.file = file;
  }

  read(): StoreState {
    if (!existsSync(this.file)) return empty();
    let s: StoreState;
    try {
      s = JSON.parse(readFileSync(this.file, 'utf8')) as StoreState;
    } catch {
      throw new Error(`The strategy file ${this.file} cannot be read (not JSON). Move it away to start fresh.`);
    }
    if (s?.version !== 1 || !Array.isArray(s.strategies)) throw new Error(`The strategy file ${this.file} has an unknown format.`);
    s.payments ??= [];
    return s;
  }

  /** Read, change, write: one synchronous step. */
  update<T>(fn: (s: StoreState) => T): T {
    const s = this.read();
    const out = fn(s);
    s.payments = s.payments.slice(-MAX_PAYMENTS);
    for (const x of s.strategies) x.history = x.history.slice(-MAX_HISTORY);
    this.write(s);
    return out;
  }

  private write(s: StoreState): void {
    const dir = path.dirname(this.file);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(s, null, 1), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
    chmodSync(this.file, 0o600);
  }

  strategy(id: string): Strategy | undefined {
    return this.read().strategies.find((x) => x.id === id);
  }

  /** Changes one strategy (re-read fresh); no-op when it is gone. */
  patch(id: string, fn: (x: Strategy) => void): Strategy | undefined {
    return this.update((s) => {
      const x = s.strategies.find((y) => y.id === id);
      if (x) fn(x);
      return x;
    });
  }

  /** One scheduler per file: a pid lock. A lock left by a dead process is taken over. */
  tryLock(): boolean {
    const lock = `${this.file}.lock`;
    mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(lock, 'wx', 0o600);
        writeFileSync(fd, String(process.pid));
        closeSync(fd);
        return true;
      } catch {
        const pid = Number(readFileSync(lock, 'utf8').trim());
        if (pid === process.pid) return true;
        if (Number.isInteger(pid) && pid > 0 && alive(pid)) return false;
        try {
          unlinkSync(lock);
        } catch {
          /* raced */
        }
      }
    }
    return false;
  }

  unlock(): void {
    const lock = `${this.file}.lock`;
    try {
      if (Number(readFileSync(lock, 'utf8').trim()) === process.pid) unlinkSync(lock);
    } catch {
      /* gone */
    }
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}
