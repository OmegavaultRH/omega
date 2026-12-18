/**
 * Strict UTF-8 decoder that behaves the same on every runtime (browsers, Node, Hermes).
 * Rejects truncated sequences, overlong encodings, UTF-16 surrogates (U+D800–DFFF) and code points
 * above U+10FFFF, the same set `new TextDecoder('utf-8', { fatal: true })` rejects. Like TextDecoder's default, a
 * single leading BOM (EF BB BF) is removed.
 */
export class Utf8Error extends Error {
  readonly offset: number;
  constructor(offset: number) {
    super(`invalid UTF-8 at byte ${offset}`);
    this.name = 'Utf8Error';
    this.offset = offset;
  }
}

export function utf8Decode(b: Uint8Array): string {
  let out = '';
  let i = b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? 3 : 0;
  while (i < b.length) {
    const c = b[i]!;
    let cp: number;
    let need: number;
    let min: number;
    if (c < 0x80) {
      out += String.fromCharCode(c);
      i++;
      continue;
    } else if (c >= 0xc2 && c <= 0xdf) {
      cp = c & 0x1f; need = 1; min = 0x80;
    } else if (c >= 0xe0 && c <= 0xef) {
      cp = c & 0x0f; need = 2; min = 0x800;
    } else if (c >= 0xf0 && c <= 0xf4) {
      cp = c & 0x07; need = 3; min = 0x10000;
    } else {
      throw new Utf8Error(i);
    }
    if (i + need >= b.length + 1) throw new Utf8Error(i);
    for (let k = 1; k <= need; k++) {
      const cc = b[i + k];
      if (cc === undefined || (cc & 0xc0) !== 0x80) throw new Utf8Error(i);
      cp = (cp << 6) | (cc & 0x3f);
    }
    if (cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) throw new Utf8Error(i);
    out += String.fromCodePoint(cp);
    i += need + 1;
  }
  return out;
}
