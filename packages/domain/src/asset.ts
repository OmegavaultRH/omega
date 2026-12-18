import { z } from 'zod';

export const VERIFICATION_STATUSES = ['verified', 'unverified', 'spam', 'unsupported'] as const;
export type VerificationStatus = (typeof VERIFICATION_STATUSES)[number];

export const addressSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, 'expected a 20-byte hex address')
  .transform((s) => s.toLowerCase() as `0x${string}`);

export const NATIVE = 'native' as const;

/** `<chainId>:<lowercase address | native>` */
export function assetIdOf(chainId: number, address: string | typeof NATIVE): string {
  return `${chainId}:${address === NATIVE ? NATIVE : address.toLowerCase()}`;
}

export function parseAssetId(id: string): { chainId: number; address: `0x${string}` | typeof NATIVE } {
  const m = /^(\d+):(native|0x[0-9a-f]{40})$/.exec(id);
  if (!m) throw new Error(`invalid asset id: ${id}`);
  return { chainId: Number(m[1]), address: m[2] as `0x${string}` | typeof NATIVE };
}

export const AssetSchema = z
  .object({
    chainId: z.number().int().positive(),
    address: z.union([z.literal(NATIVE), addressSchema]),
    standard: z.enum(['native', 'erc20']),
    symbol: z.string().min(1).max(32),
    name: z.string().min(1).max(100),
    decimals: z.number().int().min(0).max(255),
    verification: z.enum(VERIFICATION_STATUSES),
    /** Where the verification status came from (registry name/version, "onchain-read", "user"). */
    verificationSource: z.string().min(1),
    verifiedAt: z.number().int().optional(),
    /** Icons are only shown for verified assets; unverified tokens never get an "authentic" icon. */
    iconUrl: z.string().url().optional(),
    flags: z
      .object({
        feeOnTransfer: z.boolean().optional(),
        rebasing: z.boolean().optional(),
        upgradeableProxy: z.boolean().optional(),
      })
      .strict()
      .default({}),
  })
  .strict()
  .superRefine((a, ctx) => {
    if ((a.standard === 'native') !== (a.address === NATIVE)) {
      ctx.addIssue({ code: 'custom', message: 'native standard iff address is "native"' });
    }
    if (a.iconUrl !== undefined && a.verification !== 'verified') {
      ctx.addIssue({ code: 'custom', message: 'icons are only allowed on verified assets' });
    }
  });
export type Asset = z.infer<typeof AssetSchema>;

export function assetId(a: Pick<Asset, 'chainId' | 'address'>): string {
  return assetIdOf(a.chainId, a.address);
}

export type AssetUsability =
  | { usable: true; warnings: ('unverified' | 'fee_on_transfer' | 'rebasing')[] }
  | { usable: false; reason: 'spam' | 'unsupported' };

/** Policy for pickers: spam/unsupported are not selectable; unverified needs explicit acknowledgement. */
export function assetUsability(a: Asset): AssetUsability {
  if (a.verification === 'spam') return { usable: false, reason: 'spam' };
  if (a.verification === 'unsupported') return { usable: false, reason: 'unsupported' };
  const warnings: ('unverified' | 'fee_on_transfer' | 'rebasing')[] = [];
  if (a.verification === 'unverified') warnings.push('unverified');
  if (a.flags.feeOnTransfer) warnings.push('fee_on_transfer');
  if (a.flags.rebasing) warnings.push('rebasing');
  return { usable: true, warnings };
}
