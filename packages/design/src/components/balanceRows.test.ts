import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BalanceRows } from './BalanceRows.tsx';

const pic = createElement('img', { src: '/token-logos/eth.png', alt: '', 'data-pic': 'eth' });

describe('BalanceRows token pictures', () => {
  it('draws the picture before the amount and still prints the unit as text', () => {
    const html = renderToStaticMarkup(createElement(BalanceRows, { vault: { balance: { raw: 2n * 10n ** 18n, decimals: 18, symbol: 'ETH' }, icon: pic }, wallet: { balance: { raw: 10n ** 18n, decimals: 18, symbol: 'ETH' } } }));
    expect(html).toContain('om-bal__icon');
    expect(html).toContain('data-pic="eth"');
    expect(html.indexOf('data-pic="eth"')).toBeLessThan(html.indexOf('om-bal__num'));
    expect(html.match(/om-bal__unit">ETH/g)?.length).toBe(2);
    expect(html.match(/om-bal__icon/g)?.length).toBe(1);
  });

  it('is decorative and optional: no picture on "No vault" / "Not connected", hidden from screen readers', () => {
    const html = renderToStaticMarkup(createElement(BalanceRows, { vault: { balance: undefined, none: true, icon: pic }, wallet: { balance: undefined, disconnected: true, icon: pic } }));
    expect(html).not.toContain('om-bal__icon');
    const unknown = renderToStaticMarkup(createElement(BalanceRows, { vault: { balance: { unknown: true, symbol: 'ETH' }, icon: pic }, wallet: { balance: undefined, disconnected: true } }));
    expect(unknown).toContain('<span class="om-bal__icon" aria-hidden="true">');
  });
});
