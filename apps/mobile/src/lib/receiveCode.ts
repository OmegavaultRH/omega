/**
 * Receive codes for private sends (omega-rc2, @omega/sdk/shielded). A receive code is what a recipient shares so a
 * sender can spend a privacy-pool note into a NEW note for them. It carries a pool, a one-time precommitment and the
 * recipient's exit commitment (their public ragequit path). It contains no secret and no address of the recipient.
 *
 * COMING SOON: no privacy pool is deployed on any network yet, so a code can be inspected here but nothing can be
 * sent with it. Creating a code needs the pool wallet's Poseidon note secrets, which this app does not hold.
 */
import { encodeShieldedSendNote, parseReceiveCode, type ReceiveCode } from '@omega/sdk/shielded';
import { getChain } from '@omega/chain';

export type ReceiveCodeCheck =
  | { ok: true; code: ReceiveCode; chainName: string; actionBytes: number; facts: { label: string; value: string }[]; warnings: string[] }
  | { ok: false; reason: string };

const short = (h: string, n = 10) => (h.length > 2 * n + 2 ? `${h.slice(0, n + 2)}…${h.slice(-n)}` : h);

export function inspectReceiveCode(input: string, opts: { expectedChainId?: number } = {}): ReceiveCodeCheck {
  const raw = input.trim();
  if (!raw) return { ok: false, reason: 'Paste a receive code.' };
  if (/^omega-rc1:/.test(raw)) return { ok: false, reason: 'This is an old code. Money sent with it would have no emergency exit. Ask the person for a new code.' };
  let code: ReceiveCode;
  try {
    code = parseReceiveCode(raw);
  } catch (e) {
    return { ok: false, reason: `This isn\'t a valid receive code (omega-rc2) (${e instanceof Error ? e.message : String(e)}).` };
  }
  const chain = getChain(code.chainId);
  const warnings: string[] = [];
  if (opts.expectedChainId !== undefined && code.chainId !== opts.expectedChainId) warnings.push(`This code is for chain ${code.chainId}, not ${opts.expectedChainId}. Money sent on the wrong network would not reach them.`);
  if (!chain) warnings.push(`Omega doesn't support chain ${code.chainId}.`);
  warnings.push('One code, one payment: each code works only once. Ask for a new code for every payment.');
  const data = encodeShieldedSendNote(code);
  return {
    ok: true,
    code,
    chainName: chain ? `${chain.name} · ${chain.id}` : `chain ${code.chainId}`,
    actionBytes: (data.length - 2) / 2,
    facts: [
      { label: 'Network', value: chain ? `${chain.name} · ${chain.id}` : `chain ${code.chainId}` },
      { label: 'Their privacy pool', value: short(code.pool, 6) },
      { label: 'One-time code part (precommitment)', value: short(`0x${code.precommitment.toString(16).padStart(64, '0')}`) },
      { label: 'Emergency exit (exit commitment)', value: short(code.exitCommitment) },
      { label: 'Contains', value: 'No secret, no recipient address' },
    ],
    warnings,
  };
}

/** What a private send keeps hidden and what stays public. Keep in sync with docs/privacy/shielded-actions.md. */
export const PRIVATE_SEND_VISIBILITY: readonly { field: string; state: 'public' | 'hidden' }[] = [
  { field: 'Amount and asset', state: 'public' },
  { field: 'Time of the send', state: 'public' },
  { field: 'The helper that sends it, and its fee', state: 'public' },
  { field: 'Which deposit the money came from', state: 'hidden' },
  { field: 'Who receives it', state: 'hidden' },
];
