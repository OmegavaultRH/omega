/**
 * Clipboard address-substitution and poisoning checks (pure). Malware ("clippers") replaces a copied address in the
 * clipboard with a lookalike; address-poisoning plants lookalikes in history. We compare:
 *   1. what the app itself copied (if anything) with what was pasted,
 *   2. the pasted address with the user's address book for prefix/suffix lookalikes (@omega/security),
 *   3. at review time, the address shown on screen with the address encoded in the payload.
 * The UI shows the full address in groups of four and never truncates the recipient on the review sheet.
 */
import { findLookalikes, isKnownAddress, type AddressBookEntry, type LookalikeMatch } from '@omega/security';
import { checkAddressInput, type AddressCheck } from './address';

export interface RecipientAssessment {
  input: AddressCheck;
  /** The app copied an address earlier and the pasted one differs from it. */
  substitution?: { copied: `0x${string}`; pasted: `0x${string}`; samePrefixSuffix: boolean };
  known?: AddressBookEntry;
  lookalikes: LookalikeMatch[];
  /** Blocking issues the user cannot dismiss vs warnings they can acknowledge. */
  level: 'block' | 'warn' | 'notice' | 'ok';
  messages: string[];
}

export function assessRecipient(raw: string, opts: { addressBook: readonly AddressBookEntry[]; lastCopiedByApp?: string | null; pasted?: boolean }): RecipientAssessment {
  const input = checkAddressInput(raw);
  const messages: string[] = [];
  if (!input.ok) return { input, lookalikes: [], level: 'block', messages };
  let level: RecipientAssessment['level'] = 'ok';
  const out: RecipientAssessment = { input, lookalikes: [], level, messages };

  if (opts.pasted && opts.lastCopiedByApp) {
    const copied = checkAddressInput(opts.lastCopiedByApp);
    if (copied.ok && copied.address.toLowerCase() !== input.address.toLowerCase()) {
      const a = copied.address.toLowerCase();
      const b = input.address.toLowerCase();
      const samePrefixSuffix = a.slice(0, 6) === b.slice(0, 6) && a.slice(-4) === b.slice(-4);
      out.substitution = { copied: copied.address, pasted: input.address, samePrefixSuffix };
      messages.push(
        samePrefixSuffix
          ? 'The pasted address starts and ends like the one Omega Wallet copied, but the middle is different. Your clipboard may have been altered.'
          : 'The pasted address is not the one Omega Wallet copied for you. Check where it came from.',
      );
      level = 'block';
    }
  }

  const known = isKnownAddress(input.address, opts.addressBook);
  if (known) out.known = known;
  else {
    out.lookalikes = findLookalikes(input.address, opts.addressBook);
    if (out.lookalikes.length) {
      const m = out.lookalikes[0]!;
      messages.push(`Looks like “${m.similarTo.label}” (same first ${m.prefixLen} and last ${m.suffixLen} characters) but it is a different address. This is how address poisoning works.`);
      if (level !== 'block') level = 'warn';
    }
  }
  if (input.checksum === 'absent' && level === 'ok') {
    messages.push('This address has no checksum (all one case), so typos cannot be detected. Compare every group below.');
    level = 'notice';
  }
  out.level = level;
  return out;
}

/** Review-time check: the address on screen must equal the payload recipient byte for byte. */
export function displayedMatchesPayload(displayed: string, payloadRecipient: string): boolean {
  const a = checkAddressInput(displayed);
  const b = checkAddressInput(payloadRecipient);
  return a.ok && b.ok && a.address === b.address;
}
