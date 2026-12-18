/** Text helpers for the Glass UI (pure). */

/** "PRIVACY & PROOF" → "Privacy & proof" (legacy labels were printed in capitals). */
export function sentence(s: string): string {
  if (s !== s.toUpperCase()) return s;
  const keep: Record<string, string> = { omega: 'OMEGA', eth: 'ETH', weth: 'WETH', usdg: 'USDG', usdc: 'USDC', hoodlock: 'HoodLock', qr: 'QR', pq: 'PQ', utc: 'UTC', id: 'ID', ip: 'IP', api: 'API', walletconnect: 'WalletConnect', robinhood: 'Robinhood', ethereum: 'Ethereum', uniswap: 'Uniswap', across: 'Across', relay: 'Relay', i: 'I' };
  const lower = s.toLowerCase();
  const out = lower.replace(/[a-z0-9][a-z0-9-]*/g, (w) => keep[w] ?? (/^(ml-dsa-\d+|erc-\d+|eip-\d+|b-\d+)$/.test(w) ? w.toUpperCase() : /^(yyyy-mm-dd|hh:mm)$/.test(w) ? w.toUpperCase() : w));
  return out.replace(/yyyy-mm-dd/g, 'YYYY-MM-DD').replace(/hh:mm/g, 'HH:MM').replace(/^./, (c) => c.toUpperCase());
}

