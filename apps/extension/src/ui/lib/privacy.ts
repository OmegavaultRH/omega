/**
 * Extension side of private payments (docs/privacy/shielded-actions.md, stealth-addresses.md). The extension holds no
 * note secrets and never signs:
 *  - a receive code (`omega-rc2:`) is paid from a note, and notes live in the web app's encrypted notes file, so the
 *    destination is handed to the web app in the URL fragment (never sent to a server);
 *  - a stealth meta-address (`st:eth:0x…`) is paid with an ordinary transfer to a fresh stealth address plus an
 *    ERC-5564 announcement: two jobs, reviewed here and signed on the web app (existing handoff);
 *  - incoming stealth payments are found with a view-only scanning key (`omega-sk1:`) held in memory only.
 */
import { getAddress, isAddress, keccak256, type Hex } from 'viem';
import { formatStealthMetaAddressUri, generateStealthAddress, parseStealthMetaAddress } from '@omega/crypto';
import { buildAnnounceTx, buildAnnouncementMetadata, buildStealthSendViaOmega, feeDeadline, omegaFeeLine, readStealthMetaAddress, resolveOmegaFee, stealthDeployment, wrapperFee, type ReadClient } from '@omega/chain';

const BN254_R = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;

/** Mirror of @omega/sdk `ReceiveCode` (the extension does not bundle the SDK); privacy.test.ts checks they agree. */
export interface ReceiveCode {
  chainId: number;
  pool: `0x${string}`;
  precommitment: bigint;
  exitCommitment: Hex;
}

/** Mirror of @omega/sdk parseReceiveCode: `omega-rc2:<chainId>:<pool>:<precommitment>:<exitCommitment>`. */
export function parseReceiveCode(s: string): ReceiveCode {
  const m = /^omega-rc2:(\d{1,10}):(0x[0-9a-fA-F]{40}):([0-9a-f]{64}):([0-9a-f]{64})$/.exec(s.trim());
  if (!m) throw new Error('not an omega-rc2 receive code');
  const pre = BigInt(`0x${m[3]}`);
  if (pre === 0n || pre >= BN254_R) throw new Error('precommitment is not a field element');
  if (/^0+$/.test(m[4]!)) throw new Error('it has no emergency exit (exit commitment)');
  return { chainId: Number(m[1]), pool: getAddress(m[2]!), precommitment: pre, exitCommitment: `0x${m[4]}` as Hex };
}

export interface PreparedStealthSend {
  stealthAddress: `0x${string}`;
  transferTx: { chainId: number; to: `0x${string}`; data: Hex; value: bigint };
  announceTx: { chainId: number; to: `0x${string}`; data: Hex; value: bigint };
  /** Omega fee line for the review (STEALTH_SEND), e.g. "None yet. 0.10% once Omega's fee contracts are live." */
  omegaFeeText?: string;
  /**
   * Set when the Omega send contract is deployed and the live rate is above 0: ONE transaction (sendTx) pays the
   * stealth address and announces it; transferTx/announceTx are then not used.
   */
  viaOmega?: { sendTx: { chainId: number; to: `0x${string}`; data: Hex; value: bigint }; fee: bigint; delivered: bigint; bps: number };
}

export type PrivateDestination =
  | { kind: 'receive_code'; rc: ReceiveCode; code: string; problems: string[] }
  | { kind: 'stealth_meta'; metaAddress: Hex; uri: string; problems: string[] }
  | { kind: 'registrant'; account: `0x${string}`; problems: string[] }
  | { kind: 'invalid'; error: string };

/** Same rules as the web app's parser: wrong chain is a problem, rc1 is refused, nothing is silently fixed. */
export function parsePrivateDestination(input: string, chainId: number): PrivateDestination {
  const s = input.trim();
  if (!s) return { kind: 'invalid', error: 'Paste a receive code (omega-rc2:…), a private address (st:eth:0x…) or an account address.' };
  if (s.length > 400) return { kind: 'invalid', error: 'Too long to be a receive code or private address.' };
  if (s.startsWith('omega-rc1:')) return { kind: 'invalid', error: 'This is an old receive code (omega-rc1) without an emergency exit (exit commitment). Ask the receiver for a new omega-rc2 code.' };
  if (s.startsWith('omega-rc')) {
    try {
      const rc = parseReceiveCode(s);
      const problems = rc.chainId === chainId ? [] : [`This code is for chain ${rc.chainId}; the extension is on chain ${chainId}.`];
      return { kind: 'receive_code', rc, code: s, problems };
    } catch (e) {
      return { kind: 'invalid', error: `Not a valid receive code: ${(e as Error).message}.` };
    }
  }
  if (/^st:/i.test(s) || /^0x[0-9a-fA-F]{132}$/.test(s)) {
    try {
      const m = parseStealthMetaAddress(s);
      return { kind: 'stealth_meta', metaAddress: m.hex, uri: formatStealthMetaAddressUri(m.hex, 'eth'), problems: stealthDeployment(chainId) ? [] : [`No ERC-5564 announcer is verified on chain ${chainId}.`] };
    } catch (e) {
      return { kind: 'invalid', error: `Not a valid private address (stealth meta-address): ${(e as Error).message}.` };
    }
  }
  if (isAddress(s, { strict: false })) return { kind: 'registrant', account: getAddress(s), problems: stealthDeployment(chainId) ? [] : [`No ERC-6538 registry is verified on chain ${chainId}.`] };
  return { kind: 'invalid', error: 'This is not a receive code, private address or account address.' };
}

/** Web-app link that opens Privacy → Send pre-filled. The destination travels in the fragment only. */
export function webSendUrl(webAppUrl: string, destination: string): string {
  const u = new URL('/privacy', webAppUrl);
  return `${u.origin}${u.pathname}#send=${encodeURIComponent(destination.trim())}`;
}

export function webPrivacyUrl(webAppUrl: string, tab: 'receive' | 'send' | 'exit'): string {
  const u = new URL('/privacy', webAppUrl);
  return `${u.origin}${u.pathname}#tab=${tab}`;
}

/** jobs.create payloads for a stealth payment: the transfer, then the announcement. Both are public transactions. */
export function stealthJobs(from: string, p: PreparedStealthSend, amount: bigint, fmtAmount: string, idem: (k: string) => string, fmtWei: (v: bigint) => string = (v) => `${v} wei`) {
  const t = p.transferTx;
  const a = p.announceTx;
  const common = { permissions: 'None requested', feeProvider: 'Not applicable', feeNetwork: 'Set by your wallet', feeOmega: p.omegaFeeText ?? 'None', slippage: 'Not applicable', minReceived: 'Not applicable' };
  if (p.viaOmega) {
    const v = p.viaOmega;
    return [
      {
        kind: 'transfer' as const,
        idempotencyKey: idem('stealth_omega'),
        material: { chainId: v.sendTx.chainId, from: getAddress(from), to: getAddress(v.sendTx.to), recipient: getAddress(p.stealthAddress), assetId: `${v.sendTx.chainId}:native`, amountRaw: amount.toString(), valueRaw: v.sendTx.value.toString(), calldataHash: keccak256(v.sendTx.data) },
        tx: { to: getAddress(v.sendTx.to), data: v.sendTx.data, value: v.sendTx.value.toString(), chainId: v.sendTx.chainId },
        summary: `Private send ${fmtAmount} ETH to a one-time (stealth) address through Omega (one transaction)`,
        display: { ...common, feeOmega: `${(v.bps / 100).toFixed(2)}% (${fmtWei(v.fee)} ETH)`, minReceived: `${fmtWei(v.delivered)} ETH`, amount: `${fmtAmount} ETH`, balanceChange: `−${fmtAmount} ETH`, route: `Omega send contract ${getAddress(v.sendTx.to)} takes the Omega fee, pays the rest to the new one-time address ${p.stealthAddress} and posts the public note in the same transaction; your account and the amount are public` },
      },
    ];
  }
  return [
    {
      kind: 'transfer' as const,
      idempotencyKey: idem('stealth_tx'),
      material: { chainId: t.chainId, from: getAddress(from), to: getAddress(t.to), recipient: getAddress(p.stealthAddress), assetId: `${t.chainId}:native`, amountRaw: amount.toString(), valueRaw: t.value.toString(), calldataHash: keccak256(t.data) },
      tx: { to: getAddress(t.to), data: t.data, value: t.value.toString(), chainId: t.chainId },
      summary: `Private send ${fmtAmount} ETH to a one-time (stealth) address (1 of 2)`,
      display: { ...common, amount: `${fmtAmount} ETH`, balanceChange: `−${fmtAmount} ETH`, route: `New one-time address ${p.stealthAddress}; your account and the amount are public` },
    },
    {
      kind: 'transfer' as const,
      idempotencyKey: idem('stealth_an'),
      material: { chainId: a.chainId, from: getAddress(from), to: getAddress(a.to), assetId: `${a.chainId}:native`, amountRaw: '0', valueRaw: '0', calldataHash: keccak256(a.data) },
      tx: { to: getAddress(a.to), data: a.data, value: '0', chainId: a.chainId },
      summary: 'Tell the receiver about the private payment (2 of 2, stealth announcement)',
      display: { ...common, amount: '0 ETH', balanceChange: 'Network fee only', route: 'Public note (ERC-5564 announcer) so the receiver can find the payment; sent from your account' },
    },
  ];
}

/** Fresh stealth address (CSPRNG ephemeral key) and the two transactions; same construction as sdk.stealth.prepareSend. */
export async function prepareStealthSend(rc: ReadClient, to: { metaAddress: string } | { registrant: `0x${string}` }, amount: bigint): Promise<PreparedStealthSend> {
  const chainId = rc.chain.id;
  if (!stealthDeployment(chainId)) throw new Error(`Stealth contracts are not verified on chain ${chainId}.`);
  if (amount <= 0n) throw new Error('Amount must be more than zero.');
  let meta: string;
  if ('registrant' in to) {
    const found = await readStealthMetaAddress(rc, to.registrant);
    if (!found) throw new Error(`${getAddress(to.registrant)} has not set up a private address (stealth meta-address). Ask them for it directly.`);
    meta = found;
  } else meta = to.metaAddress;
  const g = generateStealthAddress(parseStealthMetaAddress(meta).hex);
  const a = buildAnnounceTx(chainId, { stealthAddress: g.stealthAddress, ephemeralPublicKey: g.ephemeralPublicKey, metadata: buildAnnouncementMetadata(g.viewTag) });
  const base: PreparedStealthSend = { stealthAddress: g.stealthAddress, transferTx: { chainId, to: g.stealthAddress, data: '0x', value: amount }, announceTx: { chainId, to: a.to, data: a.data, value: 0n } };
  // Omega fee (STEALTH_SEND): charged only through the deployed send contract at the live rate.
  const f = await resolveOmegaFee(rc, 'STEALTH_SEND');
  const line = omegaFeeLine({ product: 'STEALTH_SEND', amount, bps: f.bps, deployed: f.deployed });
  if (!f.deployed || f.bps <= 0 || !f.charger) return { ...base, omegaFeeText: line.text };
  const c = buildStealthSendViaOmega(chainId, f.charger, { asset: null, amount, stealthAddress: g.stealthAddress, ephemeralPublicKey: g.ephemeralPublicKey, viewTag: g.viewTag, maxFeeBps: f.bps, deadline: feeDeadline() });
  const w = wrapperFee(amount, f.bps);
  return { ...base, omegaFeeText: line.text, viaOmega: { sendTx: { chainId, to: c.to, data: c.data, value: c.value }, fee: w.fee, delivered: w.net, bps: f.bps } };
}

/** Mirror of @omega/sdk parseScanKey (`omega-sk1:<viewingKey>:<spendingPublicKey>`), view-only key material. */
export function parseScanKey(input: string): { viewingKey: Uint8Array; spendingPublicKey: Uint8Array } {
  const m = /^omega-sk1:(0x[0-9a-f]{64}):(0x0[23][0-9a-f]{64})$/.exec(input.trim());
  if (!m) throw new Error('Not an omega-sk1 scanning key.');
  const k = BigInt(m[1]!);
  if (k === 0n || k >= 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n) throw new Error('The viewing key is not valid.');
  const hex = (h: string) => Uint8Array.from(h.slice(2).match(/../g)!.map((b) => parseInt(b, 16)));
  return { viewingKey: hex(m[1]!), spendingPublicKey: hex(m[2]!) };
}
