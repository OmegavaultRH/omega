#!/usr/bin/env node
// Hosted ceremony service: one process that runs the whole phase-2 ceremony for browser participants, so the
// founder runs no command per participant. Railway service definition: infra/railway/ceremony/. Runbook:
// docs/ceremony.md ("Founder runbook").
//
//   node ceremony/host.mjs          (configured by environment variables; see infra/railway/env/ceremony.env.example)
//
//   CEREMONY_DIR          private ceremony directory (default /data/ceremony; created by `init` on first start)
//   CEREMONY_PUBLIC_DIR   public bundle directory served at / (default /data/public)
//   CEREMONY_PUBLIC_URL   https origin of this service, e.g. https://ceremony.omegavault.tech (required)
//   CEREMONY_APP_URL      app origin for participant links and upload CORS (default https://app.omegavault.tech)
//   CEREMONY_ADMIN_TOKEN  secret for /admin/* (at least 32 characters; admin endpoints are off without it)
//   CEREMONY_TITLE, CEREMONY_CONTACT, CEREMONY_DRY_RUN=true (only for rehearsals), CEREMONY_BEACON_RPC,
//   CEREMONY_BEACON_POLL_S (default 60), PORT (default 8791), CEREMONY_LISTEN (default ::)
//
// Public:  GET /status.json (queue + state), GET /<bundle files> (CORS *), GET /health,
//          POST /upload?slot=N&file=F with the open participant's token (http-lib.mjs: same checks as upload-server.mjs)
// Admin (Authorization: Bearer $CEREMONY_ADMIN_TOKEN):
//          GET  /admin/status                      queue with every participant's private link
//          POST /admin/links   {"names":[..]} | {"count":N}   add participants (order = order of turns)
//          POST /admin/skip    {"remove":false}    the open participant did not show up: move to the end (or drop)
//          POST /admin/finish  {"rpc":URL}         announce a block >= 300 ahead, wait for finality, beacon,
//                                                  finalize, verify.mjs, publish final/ and omega-ceremony.tar.gz
//
// Every step is the coordinator's own command (coordinator.mjs init / bundle / accept / announce / beacon / finalize)
// run as a child process, one at a time, so every check of the manual path applies unchanged. A complete upload
// for the open slot is accepted automatically: `accept` fully verifies it; a failing upload is set aside and the
// same participant may try again.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { CIRCUITS_ROOT, CEREMONY_DIR, pad4, readJson, writeJson, sha256 } from "./lib.mjs";
import { cors, handleUpload, send, serveStatic, safeEq, bearer, slotFiles } from "./http-lib.mjs";
import {
  emptyQueue, addParticipants, openParticipant, skipOpen, markDone, trackOpen, linkList, finishPlan, publicStatus, recordedName,
} from "./host-lib.mjs";

const env = process.env;
const DIR = path.resolve(env.CEREMONY_DIR || "/data/ceremony");
const PUB = path.resolve(env.CEREMONY_PUBLIC_DIR || "/data/public");
const PUBLIC_URL = (env.CEREMONY_PUBLIC_URL || "").replace(/\/+$/, "");
const APP_URL = (env.CEREMONY_APP_URL || "https://app.omegavault.tech").replace(/\/+$/, "");
const ALLOW_ORIGIN = env.CEREMONY_ALLOW_ORIGIN || new URL(APP_URL).origin;
const ADMIN = (env.CEREMONY_ADMIN_TOKEN || "").trim();
const TITLE = env.CEREMONY_TITLE || "Omega privacy pools - Groth16 phase-2 trusted setup";
const DRY_RUN = env.CEREMONY_DRY_RUN === "true";
const CONTACT = env.CEREMONY_CONTACT || null;
const DEFAULT_RPC = env.CEREMONY_BEACON_RPC || "https://ethereum-rpc.publicnode.com";
const POLL_MS = Math.max(1, Number(env.CEREMONY_BEACON_POLL_S || 60)) * 1000;
const PORT = Number(env.PORT || 8791);
const LISTEN = env.CEREMONY_LISTEN || "::";
const COORD = path.join(CEREMONY_DIR, "coordinator.mjs");
const VERIFY = path.join(CEREMONY_DIR, "verify.mjs");
const ARCHIVE = "omega-ceremony.tar.gz";
/** Never published, never in the archive: tokens, the queue with tokens, raw uploads, the last link (holds a token). */
const PRIVATE = ["upload-tokens.json", "host-queue.json", "incoming", "rejected", "last-bundle.json"];

if (!/^https?:\/\/[^/]+$/.test(PUBLIC_URL)) { console.error("CEREMONY_PUBLIC_URL must be the service origin, e.g. https://ceremony.omegavault.tech"); process.exit(1); }
if (ADMIN && ADMIN.length < 32) { console.error("CEREMONY_ADMIN_TOKEN must have at least 32 characters (e.g. openssl rand -base64 32)"); process.exit(1); }
const log = (msg, extra = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), msg, ...extra }));

// ---------------------------------------------------------------- state
const qFile = path.join(DIR, "host-queue.json");
const tFile = path.join(DIR, "transcript.json");
const loadQ = () => (fs.existsSync(qFile) ? readJson(qFile) : emptyQueue());
const saveQ = (q) => { writeJson(qFile + ".tmp", q); fs.chmodSync(qFile + ".tmp", 0o600); fs.renameSync(qFile + ".tmp", qFile); };
const loadT = () => (fs.existsSync(tFile) ? readJson(tFile) : null);
let state = "initializing";
let message = null;
let beaconMessage = null;
let bundledKey = null;

function writeStatus() {
  fs.mkdirSync(PUB, { recursive: true });
  const s = publicStatus({ t: loadT(), q: loadQ(), state, message, beaconMessage, publicUrl: PUBLIC_URL, contact: CONTACT });
  writeJson(path.join(PUB, "status.json.tmp"), s);
  fs.renameSync(path.join(PUB, "status.json.tmp"), path.join(PUB, "status.json"));
  return s;
}

/** One coordinator step at a time (accept, bundle, announce, beacon, finalize never overlap). */
let chain = Promise.resolve();
const serial = (fn) => {
  const p = chain.then(fn);
  chain = p.catch(() => {});
  return p;
};

function run(script, args, { quiet = false } = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [script, ...args], { cwd: CIRCUITS_ROOT, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", (d) => { out += d; if (!quiet) process.stdout.write(d); });
    p.stderr.on("data", (d) => { err += d; process.stderr.write(d); });
    p.on("close", (code) => resolve({ code, out, err }));
  });
}
const coord = (...args) => run(COORD, args);
// `bundle` prints a manual-mode link with a throw-away token; keep it out of the service log.
const bundle = (...args) => run(COORD, ["bundle", DIR, "--out", PUB, "--base-url", PUBLIC_URL, "--app-url", APP_URL, ...args], { quiet: true });
const lastLines = (s, n = 3) => s.trim().split("\n").filter(Boolean).slice(-n).join(" | ").slice(0, 500);

function runTar(args) {
  return new Promise((resolve) => {
    const p = spawn("tar", args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => resolve({ code, out, err }));
  });
}

// ---------------------------------------------------------------- open phase
/** Give the open participant the upload token of the next slot, re-bundle the round if it changed, publish status. */
async function syncOpen() {
  let q = trackOpen(loadQ());
  saveQ(q);
  const t = loadT();
  if (!t) return;
  if (t.beaconAnnouncement || t.beacon) {
    writeJson(path.join(DIR, "upload-tokens.json"), {});
    return;
  }
  const k = t.contributions.length;
  if (bundledKey !== k) {
    const r = await bundle("--upload-url", `${PUBLIC_URL}/upload`, ...(CONTACT ? ["--contact", CONTACT] : []));
    if (r.code !== 0) throw new Error(`bundle failed: ${lastLines(r.err || r.out)}`);
    bundledKey = k;
  }
  // `bundle` writes a random token for the next slot; the hosted service hands that slot to the open participant.
  const open = openParticipant(q);
  const tf = path.join(DIR, "upload-tokens.json");
  writeJson(tf, open ? { [String(k + 1)]: open.token } : {});
  fs.chmodSync(tf, 0o600);
  state = open ? "open" : "idle";
  message = null;
  writeStatus();
}

const incomingDir = (slot) => path.join(DIR, "incoming", `slot-${pad4(slot)}`);
const queued = new Set();

/** After each stored upload: once the slot holds every file, accept it (full verification by coordinator.mjs). */
function onStored({ slot }) {
  if (queued.has(slot)) return;
  if (!slotFiles(slot).every((f) => fs.existsSync(path.join(incomingDir(slot), f)))) return;
  queued.add(slot);
  serial(() => acceptSlot(slot)).catch((e) => log("accept error", { error: String(e.message || e) })).finally(() => queued.delete(slot));
}

async function acceptSlot(slot) {
  const t = loadT();
  if (!t || t.contributions.length + 1 !== slot || t.beaconAnnouncement || t.beacon) return;
  const from = incomingDir(slot);
  const open = openParticipant(loadQ());
  if (!open) return;
  let receiptName = "";
  try { receiptName = readJson(path.join(from, `attestation_${pad4(slot)}.json`)).participant; } catch { /* accept reports it */ }
  const name = recordedName({ q: loadQ(), open, receiptName, slot, recorded: t.contributions.map((c) => c.name) });
  state = "checking";
  writeStatus();
  log("accepting", { slot, name });
  const r = await coord("accept", DIR, "--name", name, "--from", from);
  let q = loadQ();
  if (r.code === 0) {
    q = markDone(q, open.id, slot);
    q.lastResult = { slot, id: open.id, ok: true, at: new Date().toISOString() };
    saveQ(q);
    fs.rmSync(from, { recursive: true, force: true });
    log("accepted", { slot, name });
  } else {
    // Set the files aside so the same participant can try again; keep only the last few rejected uploads.
    const rej = path.join(DIR, "rejected");
    fs.mkdirSync(rej, { recursive: true });
    fs.renameSync(from, path.join(rej, `slot-${pad4(slot)}-${Date.now()}`));
    for (const old of fs.readdirSync(rej).sort().slice(0, -3)) fs.rmSync(path.join(rej, old), { recursive: true, force: true });
    const error = lastLines(r.err || r.out, 2).replace(/^ERROR: /, "");
    q.lastResult = { slot, id: open.id, ok: false, error, at: new Date().toISOString() };
    saveQ(q);
    log("rejected", { slot, error });
  }
  await syncOpen();
}

// ---------------------------------------------------------------- finish: announce → beacon → finalize → verify → publish
let beaconTimer = null;

async function announce(plan) {
  const t = loadT();
  let blockNumber = plan.blockNumber;
  if (!plan.synthetic) {
    const res = await fetch(plan.rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }) });
    const head = parseInt((await res.json()).result, 16);
    if (!Number.isInteger(head) || head <= 0) throw new Error("could not read the chain head from the RPC");
    blockNumber = head + plan.blocksAhead;
  }
  // coordinator.mjs refuses (with --rpc) a block less than 50 ahead; dry runs with a shorter distance skip that check.
  const withRpc = !plan.synthetic && plan.blocksAhead > 50;
  const r = await coord("announce", DIR, "--block-number", String(blockNumber), ...(withRpc ? ["--rpc", plan.rpc] : []));
  if (r.code !== 0) throw new Error(lastLines(r.err || r.out));
  const q = loadQ();
  q.finish = { ...plan, blockNumber, requestedAt: new Date().toISOString() };
  saveQ(q);
  fs.rmSync(path.join(DIR, "incoming", `slot-${pad4(t.contributions.length + 1)}`), { recursive: true, force: true });
  state = "closed";
  beaconMessage = `waiting for Ethereum mainnet block ${blockNumber}${plan.synthetic ? " (dry run: synthetic hash)" : " to be mined and finalized"}`;
  await syncOpen();
  // Publish the announcement right away (transcript.md in the public folder names the block).
  const b = await bundle();
  if (b.code !== 0) throw new Error(`bundle failed: ${lastLines(b.err || b.out)}`);
  writeStatus();
  return blockNumber;
}

function scheduleBeacon(delay = 0) {
  if (beaconTimer) return;
  beaconTimer = setTimeout(async () => {
    beaconTimer = null;
    try {
      const applied = await serial(async () => {
        const t = loadT();
        if (t.beacon) return true;
        const f = loadQ().finish;
        if (!f) throw new Error("announced, but the finish settings are missing; call POST /admin/finish again");
        const args = f.synthetic ? ["--block-hash", f.blockHash] : ["--rpc", f.rpc, ...(f.allowUnfinalized ? ["--allow-unfinalized"] : [])];
        const r = await coord("beacon", DIR, ...args);
        if (r.code === 0) return true;
        beaconMessage = lastLines(r.err || r.out, 1).replace(/^ERROR: /, "");
        writeStatus();
        return false;
      });
      if (applied) await serial(completeFinal);
      else scheduleBeacon(POLL_MS);
    } catch (e) {
      state = "error";
      message = String(e.message || e).slice(0, 500);
      writeStatus();
      log("beacon error", { error: message });
      scheduleBeacon(POLL_MS);
    }
  }, delay);
}

async function completeFinal() {
  let t = loadT();
  beaconMessage = null;
  if (!t.final) {
    state = "closed";
    message = "beacon applied; finalizing (full verification of every key)";
    writeStatus();
    const r = await coord("finalize", DIR);
    if (r.code !== 0) throw new Error(`finalize failed: ${lastLines(r.err || r.out)}`);
    t = loadT();
  }
  let q = loadQ();
  if (!q.final) {
    message = "finalized; running verify.mjs (recompiles the circuits and re-checks everything)";
    writeStatus();
    const f = q.finish;
    const v = await run(VERIFY, [DIR, ...(f && !f.synthetic ? ["--rpc", f.rpc] : [])], { quiet: true });
    fs.writeFileSync(path.join(DIR, "verify.txt"), v.out + v.err);
    const passed = (v.out.match(/^\s+PASS\s/gm) || []).length;
    const failed = (v.out.match(/^\s+FAIL\s/gm) || []).length;
    const verify = { ok: v.code === 0 && v.out.includes("RESULT: all checks passed"), passed, failed, at: new Date().toISOString() };
    log("verify.mjs", verify);
    const b = await bundle();
    if (b.code !== 0) throw new Error(`bundle failed: ${lastLines(b.err || b.out)}`);
    fs.copyFileSync(path.join(DIR, "verify.txt"), path.join(PUB, "verify.txt"));
    const archive = await makeArchive();
    q = loadQ();
    q.final = { verify, archive };
    saveQ(q);
  }
  state = "final";
  message = q.final.verify.ok ? null : "verify.mjs reported a failure: see verify.txt";
  writeStatus();
}

/** The whole ceremony directory minus private files, for the lead's `install` and for anyone to re-verify. */
async function makeArchive() {
  const out = path.join(PUB, ARCHIVE);
  const part = out + ".part";
  const excl = [...PRIVATE, "*.part", "*.tmp"].flatMap((x) => ["--exclude", x]);
  const r = await runTar(["-czf", part, ...excl, "-C", DIR, "."]);
  if (r.code !== 0) throw new Error(`tar failed: ${r.err.slice(0, 300)}`);
  const list = await runTar(["-tzf", part]);
  const leaked = list.out.split("\n").filter((l) => l.split("/").some((seg) => PRIVATE.includes(seg)));
  if (leaked.length) { fs.rmSync(part); throw new Error(`refusing to publish: ${leaked.join(", ")}`); }
  fs.renameSync(part, out);
  return { file: ARCHIVE, sha256: sha256(out), bytes: fs.statSync(out).size, files: list.out.split("\n").filter(Boolean).length };
}

// ---------------------------------------------------------------- admin
let adminFailures = [];
function adminAuth(req, res) {
  if (!ADMIN) { send(res, 403, { error: "admin endpoints are off: set CEREMONY_ADMIN_TOKEN" }); return false; }
  // Red team RT3-CER-04: the right token is checked first. The failure limit is global (behind the edge every client
  // has the same address), so it used to lock the founder out too: anyone could send 10 wrong guesses a minute and
  // keep POST /admin/skip unreachable while a no-show held the turn. Guesses stay limited; the token is >= 32 chars.
  if (safeEq(bearer(req), ADMIN)) return true;
  const now = Date.now();
  adminFailures = adminFailures.filter((x) => now - x < 60_000);
  if (adminFailures.length >= 10) { send(res, 429, { error: "too many attempts; wait a minute" }); return false; }
  adminFailures.push(now);
  send(res, 401, { error: "wrong admin token" });
  return false;
}

function readBody(req, max = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let s = "";
    req.on("data", (c) => { s += c; if (s.length > max) { reject(new Error("body too large")); req.destroy(); } });
    req.on("end", () => { try { resolve(s ? JSON.parse(s) : {}); } catch { reject(new Error("body must be JSON")); } });
  });
}

function adminStatus() {
  const q = loadQ();
  const t = loadT();
  return {
    ...publicStatus({ t, q, state, message, beaconMessage, publicUrl: PUBLIC_URL, contact: CONTACT }),
    links: linkList(q, APP_URL, PUBLIC_URL),
    next: !t ? "wait for initialization"
      : t.final ? `done: send the lead ${PUBLIC_URL}/${ARCHIVE} (sha256 in final.archive)`
      : t.beaconAnnouncement ? "wait: the beacon block is announced; the service finishes by itself"
      : openParticipant(q) ? "send each link to its participant; turns go in this order" : "add participants with POST /admin/links, or finish with POST /admin/finish",
  };
}

async function admin(req, res, url) {
  if (!adminAuth(req, res)) return;
  const route = `${req.method} ${url.pathname}`;
  if (route === "GET /admin/status") return send(res, 200, adminStatus());
  if (req.method !== "POST") return send(res, 405, { error: "method not allowed" });
  let body;
  try { body = await readBody(req); } catch (e) { return send(res, 400, { error: e.message }); }
  try {
    if (route === "POST /admin/links") {
      await serial(async () => {
        const t = loadT();
        if (t?.beaconAnnouncement || t?.beacon) throw new Error("contributions are closed");
        const { q, added } = addParticipants(loadQ(), body);
        saveQ(q);
        log("participants added", { count: added.length });
        if (t) await syncOpen();
      });
      return send(res, 200, adminStatus());
    }
    if (route === "POST /admin/skip") {
      await serial(async () => {
        const { q, skipped } = skipOpen(loadQ(), { remove: !!body.remove });
        const t = loadT();
        // Partial uploads of the skipped participant must not block the next one (uploads never overwrite).
        if (t) fs.rmSync(incomingDir(t.contributions.length + 1), { recursive: true, force: true });
        saveQ(q);
        log("participant skipped", { id: skipped.slice(0, 12), removed: !!body.remove });
        await syncOpen();
      });
      return send(res, 200, adminStatus());
    }
    if (route === "POST /admin/finish") {
      const blockNumber = await serial(async () => {
        const t = loadT();
        if (!t) throw new Error("not initialized yet");
        const p = finishPlan(t, body, { defaultRpc: DEFAULT_RPC });
        if (!p.ok) throw new Error(p.error);
        const partial = incomingDir(t.contributions.length + 1);
        if (fs.existsSync(partial) && fs.readdirSync(partial).length && !body.force) throw new Error("the open participant is uploading right now; wait a minute (or pass \"force\": true)");
        return announce(p.plan);
      });
      scheduleBeacon(0);
      const t = loadT();
      return send(res, 200, {
        ...adminStatus(),
        announced: blockNumber,
        postThis: `Omega privacy pools trusted setup: contributions are closed after #${t.contributions.length}. The random beacon is the hash of Ethereum mainnet block ${blockNumber}${t.dryRun ? " (DRY RUN)" : ""}. Transcript: ${PUBLIC_URL}/transcript.md`,
      });
    }
    return send(res, 404, { error: "not found" });
  } catch (e) {
    return send(res, 409, { error: String(e.message || e).slice(0, 500) });
  }
}

// ---------------------------------------------------------------- server
// Red team RT3-CER-06: Node's defaults keep a half-sent request open for 60 s (headers) / 300 s (body). Uploads are at
// most 32 MB, so 10 minutes per request is plenty; headers must arrive within 15 s.
const HEADERS_TIMEOUT_MS = Math.max(500, Number(env.CEREMONY_HEADERS_TIMEOUT_MS || 15_000));
const server = http.createServer({ headersTimeout: HEADERS_TIMEOUT_MS, requestTimeout: 600_000, keepAliveTimeout: 5_000, connectionsCheckingInterval: Math.min(1_000, Math.floor(HEADERS_TIMEOUT_MS / 2)) }, (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const isRead = req.method === "GET" || req.method === "HEAD";
  cors(res, isRead && !url.pathname.startsWith("/admin/") ? "*" : ALLOW_ORIGIN);
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  try {
    if (url.pathname === "/health") return send(res, 200, { ok: true, status: state });
    if (url.pathname.startsWith("/admin/")) return void admin(req, res, url);
    if (req.method === "POST" && url.pathname === "/upload") {
      if (state === "initializing") return send(res, 503, { error: "the ceremony is starting" });
      return handleUpload(DIR, req, res, url, { onStored });
    }
    if (isRead) return serveStatic(PUB, req, res, url);
    send(res, 405, { error: "method not allowed" });
  } catch (e) {
    send(res, 500, { error: String(e.message || e).slice(0, 200) });
  }
});

async function startup() {
  fs.mkdirSync(DIR, { recursive: true });
  fs.mkdirSync(PUB, { recursive: true });
  writeStatus();
  if (!loadT()) {
    log("initializing the ceremony (first start, empty volume)", { dir: DIR, dryRun: DRY_RUN });
    if (fs.readdirSync(DIR).some((f) => !["host-queue.json", "r1cs", "zkeys", "attestations", "final"].includes(f))) throw new Error(`${DIR} holds files but no transcript.json; refusing to initialize over them`);
    const r = await coord("init", DIR, "--title", TITLE, ...(DRY_RUN ? ["--dry-run"] : []));
    if (r.code !== 0) throw new Error(`init failed: ${lastLines(r.err || r.out)}`);
  }
  const t = loadT();
  if (DRY_RUN !== !!t.dryRun) log("note: CEREMONY_DRY_RUN differs from the existing transcript; the transcript wins", { transcriptDryRun: t.dryRun });
  // Clean up after a restart: half-written uploads; then resume whatever was in progress.
  const inc = path.join(DIR, "incoming");
  if (fs.existsSync(inc)) for (const d of fs.readdirSync(inc)) for (const f of fs.readdirSync(path.join(inc, d))) if (f.endsWith(".part")) fs.rmSync(path.join(inc, d, f));
  if (t.final) await serial(completeFinal);
  else if (t.beacon) await serial(completeFinal);
  else if (t.beaconAnnouncement) {
    state = "closed";
    beaconMessage = `waiting for Ethereum mainnet block ${t.beaconAnnouncement.blockNumber}`;
    await serial(syncOpen);
    writeStatus();
    scheduleBeacon(0);
  } else {
    await serial(syncOpen);
    onStored({ slot: t.contributions.length + 1 });
  }
  log("ready", { state, contributions: loadT().contributions.length, publicUrl: PUBLIC_URL, admin: !!ADMIN });
}

server.listen(PORT, LISTEN, () => {
  log("listening", { port: server.address().port, listen: LISTEN, dir: DIR, public: PUB });
  startup().catch((e) => {
    state = "error";
    message = String(e.message || e).slice(0, 500);
    log("startup failed", { error: message });
    try { writeStatus(); } catch { /* ignore */ }
  });
});
server.maxHeadersCount = 64;
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { server.close(); process.exit(0); });
