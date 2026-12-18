#!/usr/bin/env node
// Download a file and refuse it unless its sha256 equals the pinned value. Used by the ceremony Dockerfile.
//   node fetch-pinned.mjs <url> sha256:<64 hex> <dest>
import fs from "node:fs";
import crypto from "node:crypto";

const [url, pin, dest] = process.argv.slice(2);
const want = /^sha256:([0-9a-f]{64})$/.exec(pin || "")?.[1];
if (!url || !want || !dest) { console.error("usage: node fetch-pinned.mjs <url> sha256:<hex> <dest>"); process.exit(2); }
const res = await fetch(url, { redirect: "follow" });
if (!res.ok) { console.error(`HTTP ${res.status} for ${url}`); process.exit(1); }
const buf = Buffer.from(await res.arrayBuffer());
const got = crypto.createHash("sha256").update(buf).digest("hex");
if (got !== want) { console.error(`sha256 mismatch for ${url}: got ${got}, pinned ${want}`); process.exit(1); }
fs.writeFileSync(dest, buf, { mode: 0o755 });
console.log(`${dest}: ${buf.length} bytes, sha256 ${got} (pinned)`);
