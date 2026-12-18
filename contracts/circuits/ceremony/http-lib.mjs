// HTTP pieces shared by upload-server.mjs (manual mode) and host.mjs (hosted service). See docs/ceremony.md.
//
// Upload rules (unchanged from the first upload server): only the NEXT slot (transcript contributions + 1) is open,
// the slot's bearer token from <ceremony dir>/upload-tokens.json must match, only that slot's files are accepted
// (<circuit>_NNNN.zkey and attestation_NNNN.json), max 32 MB per file, never overwrite, closed once the beacon is
// announced. Files land in <ceremony dir>/incoming/slot-NNNN/. Uploads are not trusted: `accept` verifies them.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { CIRCUITS, pad4, readJson } from "./lib.mjs";

export const MAX_UPLOAD = 32 * 1024 * 1024;
export const TYPES = { ".json": "application/json", ".md": "text/markdown; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".zkey": "application/octet-stream", ".r1cs": "application/octet-stream", ".ptau": "application/octet-stream", ".sol": "text/plain; charset=utf-8", ".gz": "application/gzip" };

export function cors(res, origin) {
  res.setHeader("access-control-allow-origin", origin);
  res.setHeader("access-control-allow-methods", "GET, HEAD, POST, OPTIONS");
  res.setHeader("access-control-allow-headers", "authorization, content-type");
  res.setHeader("access-control-max-age", "600");
  res.setHeader("x-content-type-options", "nosniff");
  if (origin !== "*") res.setHeader("vary", "origin");
}
export const send = (res, code, body) => {
  if (res.headersSent) return;
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};
/** Constant-time string compare (hashes first, so different lengths leak nothing either). */
export const safeEq = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const h = (s) => crypto.createHash("sha256").update(s).digest();
  return crypto.timingSafeEqual(h(a), h(b));
};
export const bearer = (req) => (req.headers.authorization || "").replace(/^Bearer /, "");
export const slotFiles = (slot) => [...CIRCUITS.map((c) => `${c.id}_${pad4(slot)}.zkey`), `attestation_${pad4(slot)}.json`];

/** Is `token` still the open token of `slot` (slot still next, contributions still open)? Returns an error reply or null. */
function slotCheck(dir, slot, token) {
  const t = readJson(path.join(dir, "transcript.json"));
  if (t.beaconAnnouncement || t.beacon) return [409, "contributions are closed"];
  const next = t.contributions.length + 1;
  if (slot !== next) return [409, `slot ${slot} is not open (next is ${next})`];
  const tf = path.join(dir, "upload-tokens.json");
  const tokens = fs.existsSync(tf) ? readJson(tf) : {};
  if (!tokens[String(slot)] || !safeEq(token, tokens[String(slot)])) return [401, "missing or wrong upload token for this slot"];
  return null;
}

/** Destination files with an upload in flight (red team RT3-CER-05: one at a time, so at most 32 MB each is held). */
const inflight = new Set();

/**
 * POST /upload?slot=N&file=NAME. Calls onStored({ slot, file, dir: incoming slot dir }) after a file is written.
 */
export function handleUpload(dir, req, res, url, { onStored } = {}) {
  const slot = Number(url.searchParams.get("slot"));
  const token = bearer(req);
  const bad = slotCheck(dir, slot, token);
  if (bad) return send(res, bad[0], { error: bad[1] });
  const file = url.searchParams.get("file") || "";
  const allowed = slotFiles(slot);
  if (!allowed.includes(file)) return send(res, 400, { error: `file must be one of ${allowed.join(", ")}` });
  const slotDir = path.join(dir, "incoming", `slot-${pad4(slot)}`);
  const dest = path.join(slotDir, file);
  if (fs.existsSync(dest)) return send(res, 409, { error: `${file} was already uploaded; ask the coordinator` });
  if (inflight.has(dest)) return send(res, 409, { error: `${file} is being uploaded already` });
  const declared = Number(req.headers["content-length"] || 0);
  if (declared > MAX_UPLOAD) { send(res, 413, { error: "file too large" }); req.destroy(); return; }
  inflight.add(dest);
  const done = () => inflight.delete(dest);
  req.on("close", done);
  const chunks = [];
  let n = 0;
  req.on("data", (c) => {
    n += c.length;
    if (n > MAX_UPLOAD) { send(res, 413, { error: "file too large" }); req.destroy(); return; }
    chunks.push(c);
  });
  req.on("end", () => {
    done();
    if (n > MAX_UPLOAD || res.writableEnded) return;
    // RT3-CER-03: the turn may have moved on while the body streamed in (POST /admin/skip, the slot was accepted, the
    // beacon was announced). Check the token and the slot again before anything is written.
    let again;
    try { again = slotCheck(dir, slot, token); } catch { again = [503, "the ceremony state could not be read; try again"]; }
    if (again) return send(res, again[0], { error: again[1] });
    if (fs.existsSync(dest)) return send(res, 409, { error: `${file} was already uploaded; ask the coordinator` });
    const buf = Buffer.concat(chunks);
    try {
      fs.mkdirSync(slotDir, { recursive: true });
      fs.writeFileSync(dest + ".part", buf, { flag: "wx" });
    } catch {
      return send(res, 409, { error: `${file} is being uploaded already` });
    }
    fs.renameSync(dest + ".part", dest);
    const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
    console.log(`[upload] slot ${slot}: ${file} ${buf.length} bytes sha256 ${sha256.slice(0, 16)}…`);
    send(res, 201, { ok: true, file, bytes: buf.length, sha256 });
    onStored?.({ slot, file, dir: slotDir });
  });
}

/** GET/HEAD a file below staticDir (read-only, no directory listing, no path escape). */
export function serveStatic(staticDir, req, res, url) {
  if (!staticDir) return send(res, 404, { error: "not found" });
  let rel;
  try { rel = decodeURIComponent(url.pathname).replace(/^\/+/, ""); } catch { return send(res, 400, { error: "bad path" }); }
  if (rel === "") rel = "index.json";
  const f = path.resolve(staticDir, rel);
  if (!f.startsWith(staticDir + path.sep) || !fs.existsSync(f) || !fs.statSync(f).isFile() || path.basename(f).endsWith(".part")) return send(res, 404, { error: "not found" });
  const size = fs.statSync(f).size;
  res.writeHead(200, { "content-type": TYPES[path.extname(f)] || "application/octet-stream", "content-length": size, "cache-control": "no-store" });
  if (req.method === "HEAD") return res.end();
  fs.createReadStream(f).pipe(res);
}
