import { describe, expect, it } from 'vitest';
import { SLOW_BRIDGE_MS, slowBridgeText } from './BridgeWatch.tsx';

describe('slow bridge popup', () => {
  it('stops promising seconds after two minutes and says when the refund starts', () => {
    expect(SLOW_BRIDGE_MS).toBe(120_000);
    const txt = slowBridgeText(1797804215);
    expect(txt).not.toMatch(/seconds/);
    expect(txt).toMatch(/Nothing is lost/);
    expect(txt).toMatch(/refunded to your sending address/);
    expect(txt).toMatch(/by \d{1,2}[:.]\d{2}/);
    expect(slowBridgeText()).toMatch(/refunded to your sending address/);
  });
});
