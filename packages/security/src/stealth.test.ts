/** ERC-5564 announce / ERC-6538 registry calls and the stealth-key signature are recognized. Synthetic keys only. */
import { describe, expect, it } from 'vitest';
import { encodeFunctionData, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { buildAnnounceTx, buildAnnouncementMetadata, buildRegisterKeysTx, ERC5564_ANNOUNCER_ABI, ERC6538_EIP712, ERC6538_REGISTRY_ABI, ERC6538_REGISTRY_ADDRESS } from '@omega/chain';
import { generateStealthAddress, stealthKeysFromSecrets, stealthKeysTypedData } from '@omega/crypto';
import { decodeCalldata, decodeTypedData } from './decode.ts';
import { analyzeTransaction, analyzeTypedData } from './analyze.ts';

const USER = '0x1111111111111111111111111111111111111111' as const;
const OTHER = '0x2222222222222222222222222222222222222222' as const;
const NOW_MS = 1_800_000_000_000;
const ctx = { chainId: 4663, now: NOW_MS };
const keys = stealthKeysFromSecrets(new Uint8Array(32).fill(0xa1), new Uint8Array(32).fill(0xb2));
const g = generateStealthAddress(keys.stealthMetaAddress);
const cats = (r: { findings: { category: string; severity: string }[] }) => r.findings.map((f) => `${f.category}:${f.severity}`);

describe('announce', () => {
  it('decodes and explains a well-formed announcement without alarm', () => {
    const tx = buildAnnounceTx(4663, { stealthAddress: g.stealthAddress, ephemeralPublicKey: g.ephemeralPublicKey, metadata: buildAnnouncementMetadata(g.viewTag, { kind: 'native', amount: 10n ** 15n }) });
    const d = decodeCalldata(tx.to, tx.data);
    expect(d).toMatchObject({ kind: 'stealth_announce', functionName: 'announce' });
    expect(d.recipient).toBeUndefined();
    const r = analyzeTransaction({ from: USER, ...tx }, ctx);
    expect(r.verdict).toBe('no_known_risk');
    const f = r.findings.find((x) => x.category === 'stealth_announcement')!;
    expect(f.title).toBe('Announces a stealth payment');
    expect(f.explanation).toMatch(/moves no funds/);
    expect(f.explanation).toMatch(/sender's claim/);
  });

  it('flags a lookalike announcer, a bad ephemeral key, a missing view tag and attached value', () => {
    const data = encodeFunctionData({ abi: ERC5564_ANNOUNCER_ABI, functionName: 'announce', args: [1n, g.stealthAddress, `0x02${'00'.repeat(32)}`, '0x'] });
    const r = analyzeTransaction({ from: USER, to: OTHER, data, value: 1n }, ctx);
    expect(cats(r)).toEqual(expect.arrayContaining(['stealth_announcement:medium', 'malformed_calldata:medium', 'native_value:high']));
    expect(r.findings.filter((f) => f.category === 'malformed_calldata').map((f) => f.title)).toEqual(expect.arrayContaining(['Announcement key is not a valid public key', 'Announcement has no view tag']));
    expect(r.verdict).toBe('high_risk');
  });

  it('other schemes are reported as unknown, not malformed', () => {
    const data = encodeFunctionData({ abi: ERC5564_ANNOUNCER_ABI, functionName: 'announce', args: [2n, g.stealthAddress, '0x1234', '0x01'] });
    const r = analyzeTransaction({ from: USER, to: buildAnnounceTx(4663, { stealthAddress: g.stealthAddress, ephemeralPublicKey: g.ephemeralPublicKey, metadata: '0x01' }).to, data }, ctx);
    expect(r.findings.some((f) => f.title === 'Unknown stealth scheme')).toBe(true);
    expect(r.findings.some((f) => f.category === 'malformed_calldata')).toBe(false);
  });
});

describe('registry', () => {
  it('registerKeys says the account becomes publicly linked', () => {
    const tx = buildRegisterKeysTx(4663, { stealthMetaAddress: keys.stealthMetaAddress });
    const r = analyzeTransaction({ from: USER, ...tx }, ctx);
    expect(decodeCalldata(tx.to, tx.data).kind).toBe('stealth_register');
    const f = r.findings.find((x) => x.category === 'stealth_registration')!;
    expect(f.title).toBe('Publishes your stealth meta-address');
    expect(f.explanation).toMatch(/publicly linked/);
    expect(r.verdict).toBe('review');
  });

  it('a malformed meta-address is high risk', () => {
    const data = encodeFunctionData({ abi: ERC6538_REGISTRY_ABI, functionName: 'registerKeys', args: [1n, `0x02${'00'.repeat(65)}`] });
    expect(analyzeTransaction({ from: USER, to: ERC6538_REGISTRY_ADDRESS, data }, ctx).verdict).toBe('high_risk');
  });

  it('registerKeysOnBehalf for another account and incrementNonce are explained', () => {
    const on = encodeFunctionData({ abi: ERC6538_REGISTRY_ABI, functionName: 'registerKeysOnBehalf', args: [OTHER, 1n, '0x', keys.stealthMetaAddress] });
    expect(analyzeTransaction({ from: USER, to: ERC6538_REGISTRY_ADDRESS, data: on }, ctx).findings.some((f) => f.title === 'Publishes a stealth meta-address for another account')).toBe(true);
    const inc = encodeFunctionData({ abi: ERC6538_REGISTRY_ABI, functionName: 'incrementNonce' });
    expect(analyzeTransaction({ from: USER, to: ERC6538_REGISTRY_ADDRESS, data: inc }, ctx).findings.some((f) => f.title === 'Cancels pending registry signatures')).toBe(true);
    expect(cats(analyzeTransaction({ from: USER, to: OTHER, data: inc }, ctx))).toContain('stealth_registration:medium');
  });
});

describe('typed data', () => {
  const td = stealthKeysTypedData(USER) as unknown as Parameters<typeof decodeTypedData>[0];

  it('a stealth-key signature request from anywhere but OMEGA is critical', () => {
    expect(decodeTypedData(td).kind).toBe('stealth_key_derivation');
    const r = analyzeTypedData(td, ctx);
    expect(r.verdict).toBe('high_risk');
    expect(cats(r)).toContain('stealth_key_request:critical');
    expect(r.findings[0]!.safeActions).toEqual(['reject']);
  });

  it("is informational when OMEGA's own key setup created it", () => {
    const r = analyzeTypedData(td, { ...ctx, stealthKeyRequestFromOmega: true });
    expect(r.verdict).toBe('no_known_risk');
    expect(r.findings[0]!.title).toBe('Creates your stealth keys');
  });

  it('a lookalike domain name is not treated as the stealth-key message', () => {
    expect(decodeTypedData({ ...td, domain: { name: 'OMEGA Stealth Keys ' } }).kind).toBe('unknown');
  });

  it('ERC-6538 registry signatures are recognized and checked', async () => {
    const signer = privateKeyToAccount(`0x${'42'.repeat(32)}`); // synthetic
    const entry = { domain: { name: ERC6538_EIP712.name, version: ERC6538_EIP712.version, chainId: 4663, verifyingContract: ERC6538_REGISTRY_ADDRESS }, types: ERC6538_EIP712.types, primaryType: ERC6538_EIP712.primaryType, message: { schemeId: 1n, stealthMetaAddress: keys.stealthMetaAddress, nonce: 0n } };
    await signer.signTypedData(entry); // well-formed typed data
    const t = entry as unknown as Parameters<typeof decodeTypedData>[0];
    const r = analyzeTypedData(t, ctx);
    expect(decodeTypedData(t).kind).toBe('erc6538_registry_entry');
    expect(cats(r)).toContain('stealth_registration:low');
    const bad = analyzeTypedData({ ...t, domain: { ...t.domain, verifyingContract: OTHER }, message: { ...t.message, stealthMetaAddress: '0x1234' as Hex } }, ctx);
    expect(cats(bad)).toEqual(expect.arrayContaining(['stealth_registration:medium', 'malformed_calldata:high']));
  });
});
