import { describe, expect, it } from 'vitest';
import { matchPath, isPlainClick } from './router.ts';

describe('router', () => {
  it('matches static, param and wildcard patterns', () => {
    expect(matchPath('/', '/')).toEqual({});
    expect(matchPath('/swap', '/swap/')).toEqual({});
    expect(matchPath('/swap', '/swapx')).toBeNull();
    expect(matchPath('/review/:jobId', '/review/job_abc')).toEqual({ jobId: 'job_abc' });
    expect(matchPath('/review/:jobId', '/review/')).toBeNull();
    expect(matchPath('/help/*', '/help/user/getting-started')).toEqual({ '*': 'user/getting-started' });
    expect(matchPath('/review/:jobId', '/review/%E0%A4%A')).toBeNull();
  });
  it('only plain left clicks are routed in-app', () => {
    const e = { button: 0, metaKey: false, altKey: false, ctrlKey: false, shiftKey: false, defaultPrevented: false };
    expect(isPlainClick(e)).toBe(true);
    expect(isPlainClick({ ...e, metaKey: true })).toBe(false);
  });
});

