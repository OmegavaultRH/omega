/**
 * Log decoding against the known ABIs. Output args are JSON-safe: uint/int → decimal string,
 * address → lowercase, bytes/bytes32 → lowercase hex, bool → boolean.
 */
import { decodeEventLog, encodeAbiParameters, encodeEventTopics, toEventSelector, type Abi, type AbiEvent, type Hex } from 'viem';
import { HOODLOCK_ABI } from '@omega/chain';
import { ECONOMICS_ABIS, type EconomicsContractName } from './abi/economics.ts';
import { AGENT_ABIS, type AgentContractName } from './abi/agents.ts';

export type ContractName = 'RobinhoodLocker' | EconomicsContractName | AgentContractName;

export const ABIS: Readonly<Record<ContractName, Abi>> = {
  RobinhoodLocker: HOODLOCK_ABI as unknown as Abi,
  ...(ECONOMICS_ABIS as unknown as Record<EconomicsContractName, Abi>),
  ...(AGENT_ABIS as unknown as Record<AgentContractName, Abi>),
};

export const ECONOMICS_CONTRACTS = Object.keys(ECONOMICS_ABIS) as EconomicsContractName[];

export type JsonArg = string | boolean | JsonArg[] | { [k: string]: JsonArg };

export interface DecodedEvent {
  name: string;
  args: Record<string, JsonArg>;
}

function toJson(v: unknown): JsonArg {
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') return v.startsWith('0x') ? v.toLowerCase() : v;
  if (Array.isArray(v)) return v.map(toJson);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toJson(x)]));
  return String(v);
}

const SELECTORS = new Map<ContractName, Set<string>>();
/** True if `topic0` is the selector of an event in the contract's ABI. */
export function hasEventTopic(contract: ContractName, topic0: Hex): boolean {
  let set = SELECTORS.get(contract);
  if (!set) {
    set = new Set((ABIS[contract] ?? []).filter((x): x is AbiEvent => x.type === 'event').map((e) => toEventSelector(e).toLowerCase()));
    SELECTORS.set(contract, set);
  }
  return set.has(topic0.toLowerCase());
}

const isDynamic = (t: string) => t === 'string' || t === 'bytes' || t.endsWith(']') || t.startsWith('tuple');

/**
 * Decode a log. Only canonical encodings are accepted: viem's strict mode tolerates trailing data, extra topics
 * and dirty high bytes in indexed addresses, so the decoded values are re-encoded and compared byte for byte.
 */
export function decodeLog(contract: ContractName, log: { topics: Hex[]; data: Hex }): DecodedEvent | null {
  const abi = ABIS[contract];
  if (!abi || log.topics.length === 0) return null;
  try {
    const d = decodeEventLog({ abi, data: log.data, topics: log.topics as [Hex, ...Hex[]], strict: true });
    const args = (d.args ?? {}) as Record<string, unknown>;
    const ev = abi.find((x): x is AbiEvent => x.type === 'event' && x.name === d.eventName && toEventSelector(x).toLowerCase() === log.topics[0]!.toLowerCase());
    if (!ev) return null;
    const indexed = ev.inputs.filter((i) => i.indexed);
    if (log.topics.length !== 1 + indexed.length) return null;
    if (indexed.every((i) => !isDynamic(i.type))) {
      const topics = encodeEventTopics({ abi: [ev], eventName: ev.name, args: Object.fromEntries(indexed.map((i) => [i.name!, args[i.name!]])) } as never) as Hex[];
      if (topics.length !== log.topics.length || topics.some((t, i) => t.toLowerCase() !== log.topics[i]!.toLowerCase())) return null;
    }
    const plain = ev.inputs.filter((i) => !i.indexed);
    const data = encodeAbiParameters(plain, plain.map((i) => args[i.name!]) as never);
    if (data.toLowerCase() !== log.data.toLowerCase()) return null;
    return { name: String(d.eventName), args: Object.fromEntries(Object.entries(args).map(([k, v]) => [k, toJson(v)])) };
  } catch {
    return null;
  }
}
