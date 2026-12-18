import { describe, expect, it } from 'vitest';
import { isExtensionOrigin } from './server.ts';

describe('extension CORS origins', () => {
  it('accepts Chrome and Firefox extension origins', () => {
    expect(isExtensionOrigin('chrome-extension://abcdefghijklmnopabcdefghijklmnop')).toBe(true);
    expect(isExtensionOrigin('moz-extension://3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b90')).toBe(true);
  });
  it('rejects web pages, null and look-alikes', () => {
    for (const o of ['https://evil.example', 'null', 'chrome-extension://', 'chrome-extension://abc/../x', 'http://chrome-extension.evil.com', 'chrome-extension://abcdefgh.evil.com']) {
      expect(isExtensionOrigin(o)).toBe(false);
    }
  });
});
