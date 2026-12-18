import { crc32, deflateSync } from 'node:zlib';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { KEPT_PNG_CHUNKS, LogoFormatError, normalizeLogo, pngChunkTypes, sniffImage } from './normalize.ts';

const chunk = (type: string, data: Buffer) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td) >>> 0);
  return Buffer.concat([len, td, crc]);
};
/** A PNG whose header claims w×h pixels (a decompression bomb shape) with a tiny body. */
const bombPng = (w: number, h: number) => {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // grayscale
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.alloc(64))), chunk('IEND', Buffer.alloc(0))]);
};
const solid = (fmt: 'png' | 'jpeg' | 'webp' | 'gif', w = 300, h = 200) => sharp({ create: { width: w, height: h, channels: 4, background: { r: 200, g: 40, b: 90, alpha: 1 } } })[fmt]().toBuffer();

async function refused(input: Buffer, code: LogoFormatError['code']) {
  await expect(normalizeLogo(sharp, input)).rejects.toMatchObject({ code });
}

describe('normalizeLogo: decode and re-encode', () => {
  it('accepts PNG, JPEG, WebP and GIF and always returns a 128×128 PNG', async () => {
    for (const f of ['png', 'jpeg', 'webp', 'gif'] as const) {
      const out = await normalizeLogo(sharp, await solid(f));
      expect(out.inputFormat).toBe(f);
      const m = await sharp(out.png).metadata();
      expect([m.format, m.width, m.height, m.hasAlpha]).toEqual(['png', 128, 128, true]);
    }
  });

  it('strips EXIF, XMP, ICC and text: the output has only critical PNG chunks and none of the input bytes', async () => {
    const tracker = 'TRACK-ME-7f3a9c';
    const jpeg = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#3a6' } })
      .withExif({ IFD0: { Copyright: tracker, ImageDescription: tracker, Artist: tracker } })
      .withIccProfile('p3')
      .jpeg()
      .toBuffer();
    expect(jpeg.includes(Buffer.from(tracker))).toBe(true);
    expect((await sharp(jpeg).metadata()).exif).toBeDefined();
    const out = await normalizeLogo(sharp, jpeg);
    expect(out.png.includes(Buffer.from(tracker))).toBe(false);
    for (const c of pngChunkTypes(out.png)) expect(KEPT_PNG_CHUNKS as readonly string[]).toContain(c);
    const m = await sharp(out.png).metadata();
    expect(m.exif).toBeUndefined();
    expect(m.icc).toBeUndefined();
    expect(m.xmp).toBeUndefined();
    // PNG text chunks in the input do not survive either.
    const plain = await sharp({ create: { width: 32, height: 32, channels: 4, background: '#09f' } }).png().toBuffer();
    // Insert tEXt and eXIf chunks right after IHDR (8-byte signature + 25-byte IHDR chunk).
    const withText = Buffer.concat([plain.subarray(0, 33), chunk('tEXt', Buffer.from(`Comment\0${tracker}`, 'latin1')), chunk('eXIf', Buffer.from(`MM\0*${tracker}`, 'latin1')), plain.subarray(33)]);
    expect(pngChunkTypes(withText)).toContain('tEXt');
    expect(withText.includes(Buffer.from(tracker))).toBe(true);
    const out2 = await normalizeLogo(sharp, withText);
    expect(out2.png.includes(Buffer.from(tracker))).toBe(false);
  });

  it('refuses SVG and other markup before any decoder runs (no script can pass through)', async () => {
    await refused(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script></svg>'), 'svg_refused');
    await refused(Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>'), 'svg_refused');
    await refused(Buffer.from('﻿  <html><body>hi</body></html>'), 'svg_refused');
    // Even an SVG disguised behind whitespace/BOM, or a PNG-named file containing SVG, is refused.
    await refused(Buffer.from('   \n<svg/>'), 'svg_refused');
  });

  it('refuses other formats, empty input and garbage', async () => {
    await refused(Buffer.alloc(0), 'empty');
    await refused(await sharp({ create: { width: 8, height: 8, channels: 3, background: '#000' } }).tiff().toBuffer(), 'unsupported_format');
    await refused(Buffer.from('%PDF-1.7\n'), 'unsupported_format');
    await refused(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5]), 'decode_failed');
  });

  it('refuses pixel bombs from the header alone', async () => {
    await refused(bombPng(30000, 30000), 'too_many_pixels');
    await refused(bombPng(5000, 5000), 'too_many_pixels');
  });

  it('keeps only the first frame of an animated GIF', async () => {
    const frames = await sharp({ create: { width: 20, height: 60, channels: 4, background: '#f00' } }).gif().toBuffer();
    const anim = await sharp(frames, { animated: true }).gif({ loop: 0 }).toBuffer();
    const out = await normalizeLogo(sharp, anim);
    const m = await sharp(out.png).metadata();
    expect(m.pages ?? 1).toBe(1);
  });

  it('sniffs by magic bytes, not by name or Content-Type', () => {
    expect(sniffImage(Buffer.from('GIF89a......'))).toBe('gif');
    expect(sniffImage(Buffer.from('RIFF0000WEBPVP8 '))).toBe('webp');
    expect(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('jpeg');
    expect(sniffImage(Buffer.from('<svg'))).toBeNull();
  });
});
