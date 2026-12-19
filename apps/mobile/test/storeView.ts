/**
 * Source helpers for the store-build tests: the app's screen files, and each file "as the store build renders it"
 * (comments removed, and the branch a true store-build flag never runs dropped).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

export const ROOT = path.resolve(__dirname, '..');
export const REPO = path.resolve(ROOT, '../..');
export const read = (f: string) => readFileSync(path.join(ROOT, f), 'utf8');
export const files = (dir: string): string[] =>
  readdirSync(path.join(ROOT, dir)).flatMap((f) => {
    const rel = path.join(dir, f);
    return statSync(path.join(ROOT, rel)).isDirectory() ? files(rel) : /\.tsx?$/.test(f) && !/\.generated\./.test(f) ? [rel] : [];
  });
/** Comments out of the way, so a sentence in a comment never counts as text on screen. */
export const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, '');

/** Index just past the bracket group that opens at `i` ( "(" or "{" ). */
export function skipGroup(s: string, i: number): number {
  const open = s[i]!;
  const close = open === '(' ? ')' : '}';
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    if (s[j] === open) depth++;
    else if (s[j] === close && --depth === 0) return j + 1;
  }
  throw new Error('unbalanced');
}

/**
 * The source as the store build renders it: for every `FLAG ? A : B` where B is a bracket group, drop B (the branch
 * a true flag never runs; a string literal too). Used to prove the hidden text and buttons sit only behind the flag.
 */
export function storeView(src: string, flag: string): string {
  let out = src;
  const re = new RegExp(`\\b${flag}\\s*\\?\\s*`, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(out))) {
    let i = m.index + m[0].length;
    if (out.startsWith('null', i)) i += 4;
    else if (out[i] === "'") i = out.indexOf("'", i + 1) + 1;
    else if (out[i] === '(' || out[i] === '{') i = skipGroup(out, i);
    else continue;
    const colon = out.slice(i).match(/^\s*:\s*/);
    if (!colon) continue;
    const b = i + colon[0].length;
    if (out[b] === "'") {
      out = out.slice(0, b) + 'null' + out.slice(out.indexOf("'", b + 1) + 1);
      re.lastIndex = b;
      continue;
    }
    if (out[b] !== '(' && out[b] !== '{') continue;
    out = out.slice(0, b) + 'null' + out.slice(skipGroup(out, b));
    re.lastIndex = b;
  }
  return out;
}
export const shipped = (f: string) => storeView(storeView(code(read(f)), 'STORE_BUILD_HIDES_TOKEN_PROMOTION'), 'STORE_BUILD_HIDES_UNFINISHED');
export const SCREENS = [...files('app'), ...files('src')];
