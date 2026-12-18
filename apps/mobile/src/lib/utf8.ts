/** Minimal strict UTF-8 TextDecoder replacement (only 'utf-8'; supports { fatal }). Pure; unit tested. */
export class Utf8Decoder {
  readonly encoding = 'utf-8';
  readonly fatal: boolean;
  constructor(label = 'utf-8', opts: { fatal?: boolean } = {}) {
    if (!/^utf-?8$/i.test(label)) throw new RangeError(`unsupported encoding ${label}`);
    this.fatal = !!opts.fatal;
  }
  decode(input?: ArrayBufferView | ArrayBuffer): string {
    if (!input) return '';
    const b = input instanceof ArrayBuffer ? new Uint8Array(input) : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    let out = '';
    let i = 0;
    const bad = () => {
      if (this.fatal) throw new TypeError('invalid UTF-8');
      out += '�';
    };
    while (i < b.length) {
      const c = b[i]!;
      if (c < 0x80) { out += String.fromCharCode(c); i++; continue; }
      let n = 0, cp = 0, min = 0;
      if (c >= 0xc2 && c <= 0xdf) { n = 1; cp = c & 0x1f; min = 0x80; }
      else if (c >= 0xe0 && c <= 0xef) { n = 2; cp = c & 0x0f; min = 0x800; }
      else if (c >= 0xf0 && c <= 0xf4) { n = 3; cp = c & 0x07; min = 0x10000; }
      else { bad(); i++; continue; }
      if (i + n >= b.length + 0 && i + n > b.length - 1 + 1) { bad(); i = b.length; continue; }
      let ok = true;
      for (let k = 1; k <= n; k++) {
        const d = b[i + k];
        if (d === undefined || (d & 0xc0) !== 0x80) { ok = false; break; }
        cp = (cp << 6) | (d & 0x3f);
      }
      if (!ok || cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) { bad(); i++; continue; }
      out += String.fromCodePoint(cp);
      i += n + 1;
    }
    return out;
  }
}
