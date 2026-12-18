// Inlines src/ partials into self-contained prototype HTML files.
// <!--@css path--> -> <style>..</style>, <!--@js path--> -> <script>..</script>, <!--@raw path--> -> file text
import {readFileSync, writeFileSync, readdirSync, mkdirSync} from 'node:fs';
import {join, dirname} from 'node:path';
const root = join(dirname(new URL(import.meta.url).pathname), '..');
const src = join(root, 'src');
const dirs = {A: 'A-invisible-architecture', B: 'B-private-world', C: 'C-proof-machine'};
const inc = (p) => readFileSync(join(src, p), 'utf8');
const expand = (html) => html
  .replace(/<!--@css (.+?)-->/g, (_, p) => `<style>\n${inc(p)}\n</style>`)
  .replace(/<!--@js (.+?)-->/g, (_, p) => `<script>\n${inc(p)}\n</script>`)
  .replace(/<!--@raw (.+?)-->/g, (_, p) => inc(p));
for (const [k, out] of Object.entries(dirs)) {
  mkdirSync(join(root, out), {recursive: true});
  for (const f of readdirSync(join(src, k)).filter((f) => ['hero.html','extension.html','mobile.html'].includes(f))) {
    let html = readFileSync(join(src, k, f), 'utf8');
    for (let i = 0; i < 3; i++) html = expand(html);
    if (/https?:\/\/(?!www\.w3\.org)/.test(html.replace(/xmlns(:\w+)?="[^"]+"/g, ''))) console.warn('external URL in', k, f);
    writeFileSync(join(root, out, f), html);
    console.log('built', out + '/' + f, (html.length / 1024).toFixed(1) + ' KB');
  }
}
