/**
 * Recipient for a bridge route (Across, Relay, Omega bridge): empty means your own address. A typed address gets the
 * same checks as Send (EIP-55 checksum, zero address, token contracts, look-alikes of saved addresses), so a route is
 * never priced or built for an address the Send page would refuse.
 */
import { checkRecipientSync } from './send.ts';

export function bridgeRecipient(raw: string, me: string | null): { to: `0x${string}` } | { error: string } {
  const t = raw.trim();
  if (!t) return me ? { to: me as `0x${string}` } : { error: 'Connect your wallet first.' };
  const c = checkRecipientSync(t, me);
  if (c.level === 'invalid' || c.level === 'block' || c.lookalikeOf || !c.address) return { error: c.text || 'That is not a valid address.' };
  return { to: c.address };
}
