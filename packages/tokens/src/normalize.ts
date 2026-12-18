/**
 * Logo normalization (Node only; needs `sharp`, injected so browser bundles never pull it in).
 *
 * Input: untrusted image bytes. Output: a fixed-size 128×128 RGBA PNG with no metadata (sharp writes no EXIF, XMP,
 * ICC or text chunks unless asked), plus its dHash. Only PNG, JPEG, WebP and GIF are decoded, recognised by their
 * magic bytes (never the Content-Type header). SVG, HTML, PDF, TIFF, HEIF and every other format are refused before
 * any decoder sees them, and all other libvips loaders are blocked as defence in depth. Animated GIF/WebP: first frame
 * only. Pixel bombs are refused by `limitInputPixels`.
 */
import type SharpNS from 'sharp';
import type { Metadata } from 'sharp';
import { DHASH_H, DHASH_W, dhashFromGray } from './phash.ts';

type Sharp = typeof SharpNS;
export type LogoFormat = 'png' | 'jpeg' | 'webp' | 'gif';
export const LOGO_SIZE = 128;
/** 4096 × 4096: a logo never needs more; larger inputs are refused without decoding. */
export const MAX_INPUT_PIXELS = 4096 * 4096;

export class LogoFormatError extends Error {
  code: 'unsupported_format' | 'svg_refused' | 'decode_failed' | 'too_many_pixels' | 'empty';
  constructor(code: LogoFormatError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

/** PNG chunks that are kept in a normalized logo; every ancillary chunk (pHYs, tEXt, iTXt, zTXt, eXIf, iCCP, tIME…) is dropped. */
export const KEPT_PNG_CHUNKS = ['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'] as const;

/** List the chunk types of a PNG. Throws on a malformed chunk layout. */
export function pngChunkTypes(png: Uint8Array): string[] {
  const b = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
  const out: string[] = [];
  for (let i = 8; i < b.length; ) {
    if (i + 12 > b.length) throw new Error('truncated PNG chunk');
    const n = b.readUInt32BE(i);
    out.push(b.toString('latin1', i + 4, i + 8));
    i += 12 + n;
  }
  return out;
}

/** Rebuild a PNG keeping only KEPT_PNG_CHUNKS (CRCs are copied unchanged, chunk bodies are not touched). */
export function keepCriticalPngChunks(png: Buffer): Buffer {
  const parts: Buffer[] = [png.subarray(0, 8)];
  for (let i = 8; i < png.length; ) {
    const n = png.readUInt32BE(i);
    const type = png.toString('latin1', i + 4, i + 8);
    if ((KEPT_PNG_CHUNKS as readonly string[]).includes(type)) parts.push(png.subarray(i, i + 12 + n));
    i += 12 + n;
  }
  return Buffer.concat(parts);
}

/** Magic-byte sniffing. Returns null for anything that is not one of the four raster formats. */
export function sniffImage(b: Uint8Array): LogoFormat | null {
  const at = (i: number, ...xs: number[]) => xs.every((x, j) => b[i + j] === x);
  if (b.length >= 8 && at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'png';
  if (b.length >= 3 && at(0, 0xff, 0xd8, 0xff)) return 'jpeg';
  if (b.length >= 12 && at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'webp';
  if (b.length >= 6 && (at(0, 0x47, 0x49, 0x46, 0x38, 0x37, 0x61) || at(0, 0x47, 0x49, 0x46, 0x38, 0x39, 0x61))) return 'gif';
  return null;
}

/** True if the bytes look like SVG/XML/HTML text (checked only to give a clearer error; such input is refused anyway). */
export function looksLikeMarkup(b: Uint8Array): boolean {
  const head = new TextDecoder('utf-8', { fatal: false }).decode(b.subarray(0, 512)).replace(/^﻿/, '').trimStart().toLowerCase();
  return head.startsWith('<') || head.includes('<svg');
}

let blocked = false;
/** Block every libvips loader except the four raster ones (process-wide, idempotent). */
export function restrictLoaders(sharp: Sharp): void {
  if (blocked) return;
  sharp.block({ operation: ['VipsForeignLoad'] });
  // libvips blocks by class: VipsForeignLoad is the base of every loader; these four bases cover their buffer/file/source
  // subclasses (GIF is decoded by libnsgif).
  sharp.unblock({ operation: ['VipsForeignLoadPng', 'VipsForeignLoadJpeg', 'VipsForeignLoadWebp', 'VipsForeignLoadNsgif'] });
  blocked = true;
}

export interface NormalizedLogo {
  png: Buffer;
  /** dHash on white and on black (see logoDhashes). */
  dhash: string;
  dhashDark: string;
  inputFormat: LogoFormat;
  inputWidth: number;
  inputHeight: number;
}

/** Decode → contain into 128×128 (transparent padding) → PNG without metadata → dHash. */
export async function normalizeLogo(sharp: Sharp, input: Uint8Array): Promise<NormalizedLogo> {
  if (!input.length) throw new LogoFormatError('empty', 'empty image');
  const fmt = sniffImage(input);
  if (!fmt) {
    if (looksLikeMarkup(input)) throw new LogoFormatError('svg_refused', 'SVG, HTML and other markup images are not accepted');
    throw new LogoFormatError('unsupported_format', 'only PNG, JPEG, WebP and GIF images are accepted');
  }
  restrictLoaders(sharp);
  let meta: Metadata;
  try {
    meta = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, animated: false, failOn: 'error' }).metadata();
  } catch (e) {
    const msg = String((e as Error).message ?? e);
    if (/pixel limit|exceeds/i.test(msg)) throw new LogoFormatError('too_many_pixels', 'image is too large');
    throw new LogoFormatError('decode_failed', 'image could not be decoded');
  }
  if (meta.format !== fmt && !(fmt === 'jpeg' && meta.format === 'jpeg')) throw new LogoFormatError('unsupported_format', 'image format does not match its bytes');
  const w = meta.width ?? 0;
  const h = meta.height ?? 0;
  if (!w || !h) throw new LogoFormatError('decode_failed', 'image has no size');
  if (w * h > MAX_INPUT_PIXELS) throw new LogoFormatError('too_many_pixels', 'image is too large');
  let png: Buffer;
  try {
    png = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, animated: false, failOn: 'error' })
      .rotate() // apply EXIF orientation, then the EXIF block is dropped with all other metadata
      .resize(LOGO_SIZE, LOGO_SIZE, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 }, kernel: 'lanczos3' })
      .ensureAlpha()
      .toColourspace('srgb')
      .png({ compressionLevel: 9, adaptiveFiltering: true, palette: false })
      .toBuffer();
  } catch (e) {
    const msg = String((e as Error).message ?? e);
    if (/pixel limit|exceeds/i.test(msg)) throw new LogoFormatError('too_many_pixels', 'image is too large');
    throw new LogoFormatError('decode_failed', 'image could not be decoded');
  }
  png = keepCriticalPngChunks(png);
  const [dhash, dhashDark] = await logoDhashes(sharp, png);
  return { png, dhash, dhashDark, inputFormat: fmt, inputWidth: w, inputHeight: h };
}

/**
 * Bounding box of the "content" of an RGB raster: pixels that differ from the border colour (median of the outer
 * ring) by more than `tol` in any channel. Null when everything is background.
 */
export function contentBox(rgb: Uint8Array, w: number, h: number, tol = 40): { left: number; top: number; width: number; height: number } | null {
  const px = (x: number, y: number) => [rgb[(y * w + x) * 3]!, rgb[(y * w + x) * 3 + 1]!, rgb[(y * w + x) * 3 + 2]!] as const;
  const ring: (readonly [number, number, number])[] = [];
  for (let x = 0; x < w; x++) ring.push(px(x, 0), px(x, h - 1));
  for (let y = 0; y < h; y++) ring.push(px(0, y), px(w - 1, y));
  const med = (k: 0 | 1 | 2) => ring.map((p) => p[k]).sort((a, b) => a - b)[ring.length >> 1]!;
  const bg = [med(0), med(1), med(2)];
  // Robust box: a row/column counts only if more than `minShare` of it is content, so anti-aliased or rounded tile
  // corners do not keep the box at full size.
  const rows = new Array<number>(h).fill(0);
  const cols = new Array<number>(w).fill(0);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const p = px(x, y);
      if (Math.abs(p[0] - bg[0]!) > tol || Math.abs(p[1] - bg[1]!) > tol || Math.abs(p[2] - bg[2]!) > tol) {
        rows[y]!++;
        cols[x]!++;
      }
    }
  const minShare = 0.06;
  const t = rows.findIndex((c) => c > w * minShare);
  const b = h - 1 - [...rows].reverse().findIndex((c) => c > w * minShare);
  const l = cols.findIndex((c) => c > h * minShare);
  const r = w - 1 - [...cols].reverse().findIndex((c) => c > h * minShare);
  if (t < 0 || l < 0 || b < t || r < l) return null;
  return { left: l, top: t, width: r - l + 1, height: b - t + 1 };
}

/**
 * dHashes of a logo, robust to the cheap disguises. For each of two backgrounds (white, black): flatten, then crop to
 * the content (twice, so a logo on a plain tile on a transparent margin reduces to the logo), pad to a square and
 * reduce to 17×16 grayscale. Returns [onWhite, onBlack].
 */
export async function logoDhashes(sharp: Sharp, png: Uint8Array): Promise<[string, string]> {
  restrictLoaders(sharp);
  const base = await sharp(png, { limitInputPixels: MAX_INPUT_PIXELS }).resize(LOGO_SIZE, LOGO_SIZE, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).ensureAlpha().png().toBuffer();
  const one = async (bg: string) => {
    let img = await sharp(base).flatten({ background: bg }).removeAlpha().png().toBuffer();
    for (let i = 0; i < 2; i++) {
      const { data, info } = await sharp(img).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      const box = contentBox(data, info.width, info.height);
      if (!box || box.width < 6 || box.height < 6 || (box.width === info.width && box.height === info.height)) break;
      img = await sharp(img).extract(box).png().toBuffer();
    }
    const side = await sharp(img).metadata();
    const n = Math.max(side.width ?? 1, side.height ?? 1);
    const { data } = await sharp(img).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const corner = [data[0]!, data[1]!, data[2]!];
    const squared = await sharp(img).resize(n, n, { fit: 'contain', background: { r: corner[0]!, g: corner[1]!, b: corner[2]! } }).png().toBuffer();
    return dhashFromGray(await sharp(squared).grayscale().resize(DHASH_W, DHASH_H, { fit: 'fill', kernel: 'lanczos3' }).raw().toBuffer());
  };
  return [await one('#ffffff'), await one('#000000')];
}

/** Primary dHash (on white). */
export async function logoDhash(sharp: Sharp, png: Uint8Array): Promise<string> {
  return (await logoDhashes(sharp, png))[0];
}
