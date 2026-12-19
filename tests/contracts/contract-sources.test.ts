// The deployment records, the Sourcify source list and the public "Smart contracts on Robinhood Chain" docs page
// must list the same addresses with the same status. See contracts/script/check-contract-sources.mjs.
import { describe, expect, it } from 'vitest';
import { checkContractSources } from '../../contracts/script/check-contract-sources.mjs';

describe('contract sources on Robinhood Chain', () => {
  it('deployment records, sources.4663.json and the docs page agree', () => {
    expect(checkContractSources()).toEqual([]);
  });
});
