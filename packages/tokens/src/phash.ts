/**
 * Perceptual "difference hash" (dHash) for logos. Pure functions over 17×16 grayscale pixels, so the logo build
 * script, the API's creator-logo proxy and the tests all compute the same 256-bit value. The pixels come from
 * normalize.ts `logoDhashes` (flattened on white and on black, cropped to the content, squared, grayscale), so a
 * re-encoded, resized, padded or lightly recoloured copy of a verified logo lands close to the original.
 */

/** 17 columns × 16 rows of 0–255 grayscale, row-major → 256 bits. */
export const DHASH_W = 17;
export const DHASH_H = 16;
export const DHASH_BITS = (DHASH_W - 1) * DHASH_H;
const HEX_LEN = DHASH_BITS / 4;

/** 256-bit dHash as 64 lowercase hex characters: bit = pixel brighter than its right neighbour. */
export function dhashFromGray(px: ArrayLike<number>): string {
  if (px.length !== DHASH_W * DHASH_H) throw new Error(`dHash needs ${DHASH_W * DHASH_H} pixels, got ${px.length}`);
  let out = '';
  for (let row = 0; row < DHASH_H; row++) {
    for (let col0 = 0; col0 < DHASH_W - 1; col0 += 8) {
      let byte = 0;
      for (let col = col0; col < col0 + 8; col++) {
        const l = px[row * DHASH_W + col]!;
        const r = px[row * DHASH_W + col + 1]!;
        byte = (byte << 1) | (l > r ? 1 : 0);
      }
      out += byte.toString(16).padStart(2, '0');
    }
  }
  return out;
}

/** Number of differing bits between two hashes of the same length. */
export function hammingHex(a: string, b: string): number {
  const re = new RegExp(`^[0-9a-f]{${HEX_LEN}}$`);
  if (!re.test(a) || !re.test(b)) throw new Error(`not a ${DHASH_BITS}-bit hex hash`);
  let d = 0;
  for (let i = 0; i < HEX_LEN; i += 2) {
    let x = parseInt(a.slice(i, i + 2), 16) ^ parseInt(b.slice(i, i + 2), 16);
    while (x) {
      d += x & 1;
      x >>= 1;
    }
  }
  return d;
}

/**
 * A creator image this close (in bits, of 256) to a verified logo is treated as a copy of it and never shown.
 * Calibrated in phash.test.ts on the shipped logos: JPEG/WebP re-encodes, resizes, tints, transparent or plain
 * backgrounds and padding stay below it (a few padded square-tile logos are the known exception), distinct verified
 * logos are ≥ 57 bits apart except ETH/WETH (same family), and unrelated test pictures are ≥ 75 bits from all of
 * them. The name/symbol check runs first and does not depend on this.
 */
export const LOOKALIKE_MAX_DISTANCE = 40;

/**
 * Closest reference logo to a candidate. Both sides carry two hashes (on white, on black); the distance is the
 * smallest over all four pairs, so a copy on any plain background still meets its original.
 */
export function closestLogo(hashes: readonly string[], candidates: readonly { dhash: string; dhashDark: string }[]): { index: number; distance: number } | null {
  let best: { index: number; distance: number } | null = null;
  candidates.forEach((c, index) => {
    for (const h of hashes) {
      for (const r of [c.dhash, c.dhashDark]) {
        const distance = hammingHex(h, r);
        if (!best || distance < best.distance) best = { index, distance };
      }
    }
  });
  return best;
}
