/**
 * Synthetic, visibly patterned addresses for DEMO mode only. Never a real protocol, token, locker or user address
 * (project rule). Every place that shows one also labels it "demo address".
 */
export const DEMO_ADDR = {
  /** Key-lifecycle §6.5 test-vector vault. */
  vault: '0x00000000000000000000000000000000000A11cE',
  savings: '0x5afe5afE5afE5afE5afE5aFe5aFe5Afe5Afe5AfE',
  exchange: '0x7E577e577e577E577e577E577E577E577e577E57',
  /** Shares the first 6 and last 6 hex characters with `savings`: an address-poisoning lookalike. */
  poison: '0x5AFE5a0000000000000000000000000000FE5afE',
  token: '0xd3e0d3e0D3e0d3E0d3E0d3E0D3E0d3E0D3e0D3E0',
  spender: '0x5BAD5bad5baD5BAd5BAd5bAd5bad5Bad5Bad5bAd',
  /** Quote recipient when nothing is connected (eth_call only; never a destination). */
  placeholder: '0x0E0e0e0E0e0E0E0e0E0e0e0E0e0e0e0e0e0e0e0E',
} as const satisfies Record<string, `0x${string}`>;

export const isDemoAddress = (a: string) => Object.values(DEMO_ADDR).some((d) => d.toLowerCase() === a.toLowerCase());
