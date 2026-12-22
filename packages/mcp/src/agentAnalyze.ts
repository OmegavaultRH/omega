/**
 * Omega agent wallet calls for `omega_analyze_transaction`: the outer call (`execute`, `propose`, `approveProposal`,
 * `authorizePayment` on a v1 or v2 agent wallet) is only an envelope; what matters is what the wallet will do. This
 * decodes the envelope, then analyzes every inner call as the WALLET would make it (from = the wallet), so an unlimited
 * approval, a transfer to a burn address or a drain inside a batch is flagged like a direct call.
 *
 * `authorizePayment(token, to, amount, …)` registers a signed payment the wallet will honour (EIP-3009 through
 * ERC-1271): it is analyzed as the transfer it allows, `token.transfer(to, amount)` from the wallet.
 */
import { decodeFunctionData, encodeFunctionData, erc20Abi, getAddress, type Address, type Hex } from 'viem';
import { AGENT_WALLET_V2_ABI } from '@omega/chain';
import { analyzeTransaction, VERDICT_TEXT, NO_KNOWN_RISK_CAVEAT, type AnalysisReport, type Finding, type Verdict } from '@omega/security';

export type AgentEnvelopeFn = 'execute' | 'propose' | 'approveProposal' | 'authorizePayment';

export interface AgentEnvelope {
  fn: AgentEnvelopeFn;
  calls: { target: Address; value: bigint; data: Hex }[];
  /** propose: when the request expires (unix seconds). */
  expiresAt?: bigint;
  /** approveProposal: the request hash. */
  hash?: Hex;
  /** authorizePayment: the payment the wallet will honour. */
  payment?: { token: Address; to: Address; amount: bigint; validAfter: bigint; validBefore: bigint; nonce: Hex };
}

/** The agent wallet envelope in `data`, or null when it is none of the four calls. */
export function decodeAgentEnvelope(data: Hex | undefined): AgentEnvelope | null {
  if (!data || data.length < 10) return null;
  let d: ReturnType<typeof decodeFunctionData<typeof AGENT_WALLET_V2_ABI>>;
  try {
    d = decodeFunctionData({ abi: AGENT_WALLET_V2_ABI, data });
  } catch {
    return null;
  }
  const calls = (raw: unknown) => (raw as readonly { target: Address; value: bigint; data: Hex }[]).map((c) => ({ target: getAddress(c.target), value: c.value, data: c.data }));
  switch (d.functionName) {
    case 'execute':
      return { fn: 'execute', calls: calls(d.args[0]) };
    case 'propose':
      return { fn: 'propose', calls: calls(d.args[0]), expiresAt: d.args[1] as bigint };
    case 'approveProposal':
      return { fn: 'approveProposal', hash: d.args[0] as Hex, calls: calls(d.args[1]) };
    case 'authorizePayment': {
      const [token, to, amount, validAfter, validBefore, nonce] = d.args as readonly [Address, Address, bigint, bigint, bigint, Hex];
      const payment = { token: getAddress(token), to: getAddress(to), amount, validAfter, validBefore, nonce };
      return { fn: 'authorizePayment', payment, calls: [{ target: payment.token, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [payment.to, amount] }) }] };
    }
    default:
      return null;
  }
}

const SEV = ['info', 'low', 'medium', 'high', 'critical'] as const;
const DESCRIBE: Record<AgentEnvelopeFn, string> = {
  execute: 'runs these calls now, within the caps',
  propose: 'asks the owner to approve these calls; nothing moves until the owner approves',
  approveProposal: 'runs these calls now, once, without the caps (the owner approving an agent request)',
  authorizePayment: 'registers a signed payment the wallet will honour: anyone holding the signature can collect it until it expires',
};

export interface AgentEnvelopeAnalysis {
  verdict: Verdict;
  verdictText: string;
  caveat: string | null;
  findings: Pick<Finding, 'severity' | 'title' | 'explanation'>[];
  agentWallet: { address: Address; madeByOmegaFactory: boolean | null; function: AgentEnvelopeFn; what: string; expiresAt?: string; requestHash?: Hex; payment?: Record<string, string> };
  innerCalls: { index: number; to: Address; value: string; data: Hex; decoded: unknown; verdict: Verdict; findings: Pick<Finding, 'severity' | 'title' | 'explanation'>[] }[];
}

/**
 * Combine the outer report (simulation of the whole envelope) with one report per inner call. The outer "Unrecognized
 * function" finding is dropped: the envelope was decoded here. `madeByOmegaFactory` false is itself a finding.
 */
export function analyzeAgentEnvelope(o: { chainId: number; wallet: Address; outer: AnalysisReport; envelope: AgentEnvelope; madeByOmegaFactory: boolean | null; now: number; simulated?: boolean }): AgentEnvelopeAnalysis {
  const inner = o.envelope.calls.map((c, i) => {
    const r = analyzeTransaction({ from: o.wallet.toLowerCase() as Address, to: c.target.toLowerCase() as Address, data: c.data, value: c.value }, { chainId: o.chainId, now: o.now });
    return { index: i + 1, to: c.target, value: c.value.toString(), data: c.data, decoded: r.decoded ?? null, verdict: r.verdict, findings: r.findings.map((f) => ({ severity: f.severity, title: f.title, explanation: f.explanation })) };
  });
  const findings: Pick<Finding, 'severity' | 'title' | 'explanation'>[] = o.outer.findings.filter((f) => !(f.category === 'unknown_call' && f.title === 'Unrecognized function')).map((f) => ({ severity: f.severity, title: f.title, explanation: f.explanation }));
  if (o.madeByOmegaFactory === false) findings.push({ severity: 'high', title: 'Not an Omega agent wallet', explanation: `${o.wallet} was not created by Omega's agent wallet factory on this chain, so its caps and rules are not Omega's. The calls below were decoded as if it were one.` });
  if (o.madeByOmegaFactory === null) findings.push({ severity: 'low', title: 'Agent wallet origin not checked', explanation: 'Whether Omega’s agent wallet factory made this wallet could not be read.' });
  for (const c of inner) for (const f of c.findings) if (f.severity !== 'info') findings.push({ severity: f.severity, title: `Call ${c.index}: ${f.title}`, explanation: f.explanation });
  if (o.envelope.fn === 'authorizePayment') findings.push({ severity: 'low', title: 'Signed payment', explanation: `The wallet will honour a signed transfer of ${o.envelope.payment!.amount} base units of ${o.envelope.payment!.token} to ${o.envelope.payment!.to} until ${new Date(Number(o.envelope.payment!.validBefore) * 1000).toISOString()}.` });
  if (o.envelope.fn === 'approveProposal') findings.push({ severity: 'low', title: 'Runs above the caps', explanation: 'Approving a request runs its calls once without the spend caps (every other rule of the wallet still applies). Check each call below.' });
  const worst = Math.max(-1, ...findings.map((f) => SEV.indexOf(f.severity as (typeof SEV)[number])));
  // An inner call nobody can decode is only "unable to analyze" when the whole transaction was not simulated either: the
  // simulation of the envelope runs every inner call. (The envelope itself was decoded here, so the outer report's own
  // "unable" for an unknown function does not count.)
  const verdict: Verdict = inner.some((c) => c.verdict === 'unable_to_analyze') && o.simulated !== true ? 'unable_to_analyze' : worst >= 3 ? 'high_risk' : worst >= 1 ? 'review' : 'no_known_risk';
  findings.sort((a, b) => SEV.indexOf(b.severity as (typeof SEV)[number]) - SEV.indexOf(a.severity as (typeof SEV)[number]));
  const e = o.envelope;
  return {
    verdict,
    verdictText: VERDICT_TEXT[verdict],
    caveat: verdict === 'no_known_risk' ? NO_KNOWN_RISK_CAVEAT : null,
    findings,
    agentWallet: {
      address: o.wallet,
      madeByOmegaFactory: o.madeByOmegaFactory,
      function: e.fn,
      what: `${e.fn}: ${DESCRIBE[e.fn]} (${e.calls.length} call${e.calls.length === 1 ? '' : 's'})`,
      ...(e.expiresAt !== undefined ? { expiresAt: new Date(Number(e.expiresAt) * 1000).toISOString() } : {}),
      ...(e.hash ? { requestHash: e.hash } : {}),
      ...(e.payment ? { payment: { token: e.payment.token, to: e.payment.to, amount: e.payment.amount.toString(), validAfter: new Date(Number(e.payment.validAfter) * 1000).toISOString(), validBefore: new Date(Number(e.payment.validBefore) * 1000).toISOString(), nonce: e.payment.nonce } } : {}),
    },
    innerCalls: inner,
  };
}
