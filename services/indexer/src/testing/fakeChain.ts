/**
 * Deterministic in-memory chain for tests: blocks with hashes/parent hashes, logs, the finalized tag, reorgs,
 * injected RPC failures (rate limit, range too large). Not used outside tests.
 */
import { encodeAbiParameters, encodeEventTopics, keccak256, toHex, type Abi, type Hex } from 'viem';
import type { BlockHeader, IndexerRpc, RawLog } from '../rpc.ts';

interface FakeBlock extends BlockHeader {
  logs: RawLog[];
}

export class FakeChain implements IndexerRpc {
  blocks: FakeBlock[] = [];
  finalizedDepth = 0n;
  /** Max blocks per getLogs; larger ranges throw a range error. */
  maxRange = 1_000_000n;
  /** Throw a 429 on the next N calls. */
  rateLimitNext = 0;
  calls = { getLogs: 0, getBlock: 0 };
  includeLogTimestamps = false;
  private salt = 0;

  readonly id: number;
  readonly genesisTime: bigint;
  readonly blockTime: bigint;
  constructor(id = 31337, genesisTime = 1_700_000_000n, blockTime = 12n) {
    this.id = id;
    this.genesisTime = genesisTime;
    this.blockTime = blockTime;
    this.blocks.push(this.makeBlock(0n, ('0x' + '00'.repeat(32)) as Hex, genesisTime, 0));
  }

  private makeBlock(number: bigint, parentHash: Hex, timestamp: bigint, salt: number): FakeBlock {
    const hash = keccak256(toHex(`${this.id}:${number}:${parentHash}:${salt}`));
    return { number, hash, parentHash, timestamp, logs: [] };
  }

  get head(): bigint {
    return this.blocks[this.blocks.length - 1]!.number;
  }

  /** Mine `n` empty blocks. */
  mine(n = 1, timestamp?: bigint): void {
    for (let i = 0; i < n; i++) {
      const p = this.blocks[this.blocks.length - 1]!;
      const ts = timestamp !== undefined && i === 0 ? timestamp : p.timestamp + this.blockTime;
      this.blocks.push(this.makeBlock(p.number + 1n, p.hash, ts, this.salt));
    }
  }

  /** Mine one block at `timestamp` containing the given event logs. */
  mineWithLogs(entries: { address: Hex; abi: Abi; eventName: string; args: Record<string, unknown> }[], timestamp?: bigint): FakeBlock {
    this.mine(1, timestamp);
    const b = this.blocks[this.blocks.length - 1]!;
    entries.forEach((e, i) => {
      b.logs.push(makeLog(e.abi, e.eventName, e.args, e.address, b, i));
    });
    return b;
  }

  /** Drop blocks above `ancestor` and re-mine `n` blocks (different hashes) — simulates a reorg. */
  reorg(ancestor: bigint, n: number): void {
    this.blocks = this.blocks.filter((b) => b.number <= ancestor);
    this.salt++;
    this.mine(n);
  }

  async chainId() {
    return this.id;
  }

  private maybeFail() {
    if (this.rateLimitNext > 0) {
      this.rateLimitNext--;
      const e = new Error('HTTP request failed. Status: 429 Too Many Requests') as Error & { status: number };
      e.status = 429;
      throw e;
    }
  }

  async getBlock(tag: bigint | 'latest' | 'finalized' | 'safe'): Promise<BlockHeader | null> {
    this.calls.getBlock++;
    this.maybeFail();
    let n: bigint;
    if (tag === 'latest') n = this.head;
    else if (tag === 'finalized' || tag === 'safe') n = this.head > this.finalizedDepth ? this.head - this.finalizedDepth : 0n;
    else n = tag;
    const b = this.blocks.find((x) => x.number === n);
    return b ? { number: b.number, hash: b.hash, parentHash: b.parentHash, timestamp: b.timestamp } : null;
  }

  async getLogs(q: { address: Hex | Hex[]; fromBlock: bigint; toBlock: bigint }): Promise<RawLog[]> {
    this.calls.getLogs++;
    this.maybeFail();
    if (q.toBlock - q.fromBlock + 1n > this.maxRange) throw new Error(`query exceeds max block range ${this.maxRange}`);
    const addrs = new Set((Array.isArray(q.address) ? q.address : [q.address]).map((a) => a.toLowerCase()));
    const out: RawLog[] = [];
    for (const b of this.blocks) {
      if (b.number < q.fromBlock || b.number > q.toBlock) continue;
      for (const l of b.logs) if (addrs.has(l.address.toLowerCase())) out.push(this.includeLogTimestamps ? { ...l, blockTimestamp: b.timestamp } : { ...l });
    }
    return out;
  }
}

export function makeLog(abi: Abi, eventName: string, args: Record<string, unknown>, address: Hex, b: { number: bigint; hash: Hex }, logIndex: number): RawLog {
  const ev = abi.find((x) => x.type === 'event' && x.name === eventName);
  if (!ev || ev.type !== 'event') throw new Error(`event ${eventName} not in abi`);
  const topics = encodeEventTopics({ abi: [ev], eventName, args } as never) as Hex[];
  const nonIndexed = ev.inputs.filter((i) => !i.indexed);
  const data = encodeAbiParameters(nonIndexed, nonIndexed.map((i) => args[i.name!]) as never);
  return {
    address,
    topics,
    data,
    blockNumber: b.number,
    blockHash: b.hash,
    transactionHash: keccak256(toHex(`tx:${b.hash}:${logIndex}`)),
    logIndex,
  };
}
