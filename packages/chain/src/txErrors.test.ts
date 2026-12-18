import { describe, expect, it } from 'vitest';
import { BaseError, encodeAbiParameters, encodeErrorResult, parseAbi } from 'viem';
import { decodeOmegaError, explainRevert, findRevert, txErrorText } from './txErrors.ts';

const quoteExpired = encodeErrorResult({ abi: parseAbi(['error QuoteExpired(uint64 deadline)']), errorName: 'QuoteExpired', args: [1_700_000_000n] });
const notAdapter = encodeErrorResult({ abi: parseAbi(['error NotProductAdapter(bytes32 productId, address caller)']), errorName: 'NotProductAdapter', args: [`0x${'11'.repeat(32)}`, '0x000000000000000000000000000000000000dEaD'] });

describe('contract errors in plain words', () => {
  it('decodes Omega errors by selector, with arguments', () => {
    expect(quoteExpired.slice(0, 10)).toBe('0x1f99570c');
    const r = decodeOmegaError(quoteExpired);
    expect(r).toMatchObject({ name: 'QuoteExpired', selector: '0x1f99570c', args: [1_700_000_000n] });
    expect(decodeOmegaError(notAdapter)?.name).toBe('NotProductAdapter');
  });

  it('names an error from its selector alone', () => {
    expect(decodeOmegaError('0x1f99570c')?.name).toBe('QuoteExpired');
  });

  it('reads "custom error 0x…" from an RPC message and never puts the selector in the message', () => {
    const e = Object.assign(new Error('This transaction would fail: execution reverted: custom error 0x1f99570c: 0000000000000000000000000000000000000000000000000000000065ec8700'), { code: 'conflict' });
    const t = txErrorText(e);
    expect(t.message).toBe('The price expired. Get a new price.');
    expect(t.message).not.toMatch(/0x/);
    expect(t.detail).toContain('QuoteExpired(1709999872)');
    expect(t.detail).toContain('0x1f99570c');
  });

  it('reads EIP-1193 error data (nested, like MetaMask)', () => {
    const e = { code: -32603, message: 'Internal JSON-RPC error.', data: { code: 3, message: 'execution reverted', data: notAdapter } };
    expect(explainRevert(e)?.message).toBe('This route is not available right now. Try again later.');
  });

  it('walks viem error causes', () => {
    const inner = Object.assign(new Error('reverted'), { data: quoteExpired });
    const e = new BaseError('Execution reverted for an unknown reason.', { cause: inner });
    expect(findRevert(e)?.name).toBe('QuoteExpired');
  });

  it('recognises a bare error name in revert text', () => {
    expect(explainRevert(new Error('The contract function "swap" reverted. Error: NotProductAdapter(bytes32 productId, address caller)'))?.message).toMatch(/not available/);
    // An HTTP word is not a revert.
    expect(explainRevert(new Error('HTTP 401 Unauthorized'))).toBeUndefined();
  });

  it('unknown selector: generic sentence, selector in detail only', () => {
    const t = txErrorText(new Error('execution reverted: custom error 0xdeadbeef'));
    expect(t.message).toBe('This transaction would fail, so nothing was sent.');
    expect(t.detail).toContain('0xdeadbeef');
  });

  it('revert strings that read like a sentence are shown; codes are not', () => {
    const errData = (s: string) => `0x08c379a0${encodeAbiParameters([{ type: 'string' }], [s]).slice(2)}` as const;
    expect(explainRevert({ data: errData('still locked') })?.message).toBe('This transaction would fail: still locked.');
    expect(explainRevert({ data: errData('STF') })?.message).toBe('This transaction would fail, so nothing was sent.');
  });

  it('non-revert errors keep their own text', () => {
    expect(explainRevert(new Error('The network could not be reached.'))).toBeUndefined();
    expect(txErrorText(new Error('The network could not be reached.')).message).toBe('The network could not be reached.');
  });
});
