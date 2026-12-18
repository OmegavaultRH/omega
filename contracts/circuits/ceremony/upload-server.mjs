#!/usr/bin/env node
// Optional upload endpoint (and static file server) for the browser ceremony page. See docs/ceremony.md, browser path.
//
//   node ceremony/upload-server.mjs <ceremony dir> [--port 8791] [--host 127.0.0.1] [--allow-origin https://app.omegavault.tech]
//                                   [--static <public dir written by coordinator.mjs bundle>]
//
// POST /upload?slot=N&file=NAME   Authorization: Bearer <slot token>   body: raw file bytes
//   accepts only the files of the NEXT slot (transcript contributions + 1): <circuit>_NNNN.zkey and attestation_NNNN.json,
//   checks the slot's token from <ceremony dir>/upload-tokens.json (written by `bundle --upload-url`), max 32 MB per
//   file, never overwrites, and stores into <ceremony dir>/incoming/slot-NNNN/. Then:
//   node ceremony/coordinator.mjs accept <dir> --name NAME --from <dir>/incoming/slot-NNNN
// GET /<path>   with --static: serves the bundle folder read-only (CORS *), for small setups and local tests.
//
// Uploads are not trusted: `accept` verifies every file. The token only stops strangers from filling the disk.
// Upload checks live in http-lib.mjs (shared with the hosted service, host.mjs).
// Put it behind an HTTPS reverse proxy in production (the page refuses plain http except for 127.0.0.1/localhost).
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { cors, handleUpload, send, serveStatic } from "./http-lib.mjs";

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const dir = argv[0] && !argv[0].startsWith("--") ? path.resolve(argv[0]) : null;
if (!dir || !fs.existsSync(path.join(dir, "transcript.json"))) { console.log("usage: node ceremony/upload-server.mjs <ceremony dir> [--port N] [--host H] [--allow-origin O] [--static DIR]"); process.exit(1); }
const port = Number(opt("--port", "8791"));
const host = opt("--host", "127.0.0.1");
const allowOrigin = opt("--allow-origin", "*");
const staticDir = opt("--static") ? path.resolve(opt("--static")) : null;

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${host}`);
  cors(res, staticDir && req.method === "GET" ? "*" : allowOrigin);
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  try {
    if (req.method === "POST" && url.pathname === "/upload") return handleUpload(dir, req, res, url);
    if (req.method === "GET" || req.method === "HEAD") return serveStatic(staticDir, req, res, url);
    send(res, 405, { error: "method not allowed" });
  } catch (e) {
    send(res, 500, { error: String(e.message || e).slice(0, 200) });
  }
});
server.listen(port, host, () => {
  console.log(`[upload-server] listening on http://${host}:${server.address().port}  (incoming: ${path.join(dir, "incoming")}${staticDir ? `, static: ${staticDir}` : ""})`);
});
