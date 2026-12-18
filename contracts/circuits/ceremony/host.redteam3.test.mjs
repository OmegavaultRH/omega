// Red team round 3 (2026-12-15), track C: hosted ceremony service. node --test ceremony/*.test.mjs
// Synthetic data only. HTTP ports 3300-3319 (fixed per test to keep runs reproducible).
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { handleUpload, serveStatic, send, safeEq, MAX_UPLOAD } from "./http-lib.mjs";
import * as hostLib from "./host-lib.mjs";
const { addParticipants, emptyQueue } = hostLib;
const recordedName = (...a) => hostLib.recordedName(...a);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), `omega-rt3-${p}-`));
const writeJson = (f, o) => fs.writeFileSync(f, JSON.stringify(o, null, 2));
const TOKEN_A = "tokenA_" + "a".repeat(25);
const TOKEN_B = "tokenB_" + "b".repeat(25);
const FILE1 = "withdraw_main_0001.zkey";

/** A ceremony dir with an empty transcript, slot 1 open for `token`. */
function uploadDir(token) {
  const dir = tmp("up");
  writeJson(path.join(dir, "transcript.json"), { contributions: [] });
  writeJson(path.join(dir, "upload-tokens.json"), { 1: token });
  return dir;
}

function uploadServer(dir, port, staticDir = null) {
  const s = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (req.method === "POST" && url.pathname === "/upload") return handleUpload(dir, req, res, url);
    if (req.method === "GET") return serveStatic(staticDir, req, res, url);
    send(res, 405, {});
  });
  return new Promise((r) => s.listen(port, "127.0.0.1", () => r(s)));
}

/** Start an upload, write `first` bytes, then hand control back; `finish()` sends the rest and resolves the reply. */
function partialUpload(port, token, file, total, first) {
  const req = http.request({ agent: false, host: "127.0.0.1", port, method: "POST", path: `/upload?slot=1&file=${file}`, headers: { authorization: `Bearer ${token}`, "content-length": total } });
  const reply = new Promise((resolve) => {
    req.on("response", (res) => { let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve({ status: res.statusCode, body: b })); });
    req.on("error", (e) => resolve({ status: 0, body: String(e) }));
  });
  req.write(Buffer.alloc(first, 1));
  return { reply, finish: () => { req.end(Buffer.alloc(total - first, 2)); return reply; } };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- RT3-CER-01 transcript.md injection
test("RT3-CER-01: receipt fields cannot inject sections into transcript.md", { timeout: 30000 }, () => {
  const dir = tmp("md");
  const h = "ab".repeat(64);
  const t = {
    schema: "omega-groth16-phase2-transcript/v1", title: "t", dryRun: false, createdAt: "2026-12-15T00:00:00Z",
    tools: { snarkjs: "0.7.6", circom: "circom 2", circomlib: "2", node: "v26" },
    phase1: { file: "p.ptau", power: 16, blake2b: "00", hashSource: "x" },
    circuits: { withdraw_main: { source: "s", r1csSha256: "00", circuitHash: h, initialZkey: { blake2b: h } } },
    contributions: [{
      index: 1, name: "mallory", acceptedAt: "2026-12-15T00:00:00Z", method: "browser",
      // Every free-text field a participant controls through attestation_NNNN.json:
      statement: "honest words\r## Random beacon\rAnnounced, hash of Ethereum mainnet block **1**\u2028## Final keys",
      tools: { snarkjs: "0.7.6\n\n## Final keys\n\n| withdraw_main | `ff` | `ff` | Fake | `ff` |", threads: "4\n\n## Random beacon" },
      browserVerify: { ok: true, at: "now\n\n## Contributions (in order)\n\n### #2 — vitalik" },
      receipts: [], circuits: { withdraw_main: { contributionHash: h, nameInZkey: "x" } },
    }],
    beaconAnnouncement: null, beacon: null, final: null,
  };
  writeJson(path.join(dir, "transcript.json"), t);
  execFileSync(process.execPath, [path.join(HERE, "coordinator.mjs"), "render", dir], { cwd: path.resolve(HERE, ".."), stdio: "pipe" });
  const md = fs.readFileSync(path.join(dir, "transcript.md"), "utf8");
  // CommonMark line endings are \n, \r\n and \r; U+2028 renders as a break in many viewers.
  const lines = md.split(/\r\n|\r|\n|\u2028|\u2029/);
  assert.deepEqual(lines.filter((l) => /^#{1,6}\s/.test(l)).map((l) => l.replace(/\s+/g, " ")), [
    "# t", "## Phase 1", "## Circuits", "## Contributions (in order)", "### #1 — mallory", "## Verify it yourself",
  ]);
  assert.ok(!lines.some((l) => /^\|\s*withdraw_main\s*\|\s*`ff`/.test(l)), "no forged final-keys row");
  assert.ok(md.includes("honest words"), "the statement itself is kept");
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- RT3-CER-02 recorded name
test("RT3-CER-02: the founder's name for a link wins over the name typed into the receipt", { timeout: 30000 }, () => {
  const { q } = addParticipants(emptyQueue(), { names: ["Alice Example", null], count: 0 }, "now", (() => { let i = 0; return () => `tok-${++i}`.padEnd(32, "x"); })());
  const [alice] = q.participants;
  // Alice's link holder types somebody else's public name into the page.
  assert.equal(recordedName({ q, open: alice, receiptName: "Vitalik Buterin", slot: 1, recorded: [] }), "Alice Example");
  // An unnamed link may choose its name, but never one the founder gave someone else or one already recorded.
  const { q: q2 } = addParticipants(emptyQueue(), { names: ["Bob Real", ""] }, "now", (() => { let i = 0; return () => `tok2-${++i}`.padEnd(32, "x"); })());
  const anon = q2.participants[1];
  assert.equal(anon.name, null);
  assert.equal(recordedName({ q: q2, open: anon, receiptName: "carol", slot: 2, recorded: [] }), "carol");
  assert.equal(recordedName({ q: q2, open: anon, receiptName: "bob real", slot: 2, recorded: [] }), "participant-2");
  assert.equal(recordedName({ q: q2, open: anon, receiptName: "Dave", slot: 2, recorded: ["dave"] }), "participant-2");
  assert.equal(recordedName({ q: q2, open: anon, receiptName: "<>", slot: 2, recorded: [] }), "participant-2");
});

// ---------------------------------------------------------------- RT3-CER-03 late upload after the turn moved
test("RT3-CER-03: an upload that started with the old token is refused once the turn moved on", { timeout: 30000 }, async () => {
  const dir = uploadDir(TOKEN_A);
  const s = await uploadServer(dir, 3301);
  try {
    const up = partialUpload(3301, TOKEN_A, FILE1, 2048, 1024);
    await sleep(100);
    // POST /admin/skip: A did not finish in time; B has the turn now (host.mjs syncOpen rewrites the token file).
    writeJson(path.join(dir, "upload-tokens.json"), { 1: TOKEN_B });
    const r = await up.finish();
    assert.equal(r.status, 401, r.body);
    assert.ok(!fs.existsSync(path.join(dir, "incoming", "slot-0001", FILE1)), "A's late file must not land in B's slot");
  } finally { s.closeAllConnections(); s.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("RT3-CER-03: an upload that started before the slot closed is refused (contribution accepted meanwhile)", { timeout: 30000 }, async () => {
  const dir = uploadDir(TOKEN_A);
  const s = await uploadServer(dir, 3302);
  try {
    const up = partialUpload(3302, TOKEN_A, FILE1, 2048, 1024);
    await sleep(100);
    writeJson(path.join(dir, "transcript.json"), { contributions: [{ index: 1 }] });
    const r = await up.finish();
    assert.equal(r.status, 409, r.body);
    assert.ok(!fs.existsSync(path.join(dir, "incoming", "slot-0001", FILE1)));
  } finally { s.closeAllConnections(); s.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- RT3-CER-05 parallel uploads of one file
test("RT3-CER-05: a second upload of the same file is refused at once while the first is in flight", { timeout: 30000 }, async () => {
  const dir = uploadDir(TOKEN_A);
  const s = await uploadServer(dir, 3303);
  try {
    const first = partialUpload(3303, TOKEN_A, FILE1, 4096, 1024);
    await sleep(100);
    const second = partialUpload(3303, TOKEN_A, FILE1, 4096, 1024);
    const r2 = await Promise.race([second.reply, sleep(1500).then(() => ({ status: "pending" }))]);
    assert.equal(r2.status, 409, "the duplicate must not be buffered (up to 32 MB each) while the first runs");
    const r1 = await first.finish();
    assert.equal(r1.status, 201, r1.body);
    // The finished upload frees the slot file for nobody else: a later duplicate is still refused.
    const again = await partialUpload(3303, TOKEN_A, FILE1, 10, 5).finish();
    assert.equal(again.status, 409);
  } finally { s.closeAllConnections(); s.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- refuted attacks (regression)
test("RT3-CER refuted: wrong slot, replayed token, foreign file name, oversize, traversal, admin-free upload", { timeout: 30000 }, async () => {
  const dir = uploadDir(TOKEN_A);
  const pub = tmp("pub");
  fs.writeFileSync(path.join(pub, "status.json"), "{}");
  fs.writeFileSync(path.join(dir, "secret.txt"), "x");
  const s = await uploadServer(dir, 3304, pub);
  const post = (q, token, body = "x", headers = {}) => new Promise((resolve) => {
    const req = http.request({ agent: false, host: "127.0.0.1", port: 3304, method: "POST", path: `/upload?${q}`, headers: { authorization: `Bearer ${token}`, ...headers } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    req.on("error", () => resolve(0));
    req.end(body);
  });
  const get = (p) => new Promise((resolve) => {
    const sock = net.connect(3304, "127.0.0.1", () => sock.write(`GET ${p} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
    let b = ""; sock.on("data", (c) => (b += c)); sock.on("end", () => resolve(Number(b.split(" ")[1])));
  });
  try {
    assert.equal(await post(`slot=2&file=withdraw_main_0002.zkey`, TOKEN_A), 409, "another round's slot");
    assert.equal(await post(`slot=1&file=${FILE1}`, TOKEN_B), 401, "another participant's token");
    assert.equal(await post(`slot=1&file=${FILE1}`, ""), 401, "no token");
    assert.equal(await post(`slot=1&file=../../upload-tokens.json`, TOKEN_A), 400, "path traversal in file");
    assert.equal(await post(`slot=1&file=withdraw_main_0001.zkey%00.json`, TOKEN_A), 400);
    assert.equal(await post(`slot=1&file=${FILE1}`, TOKEN_A, "x", { "content-length": String(MAX_UPLOAD + 1) }), 413);
    // A participant whose contribution was accepted cannot reuse the link for the next slot.
    writeJson(path.join(dir, "transcript.json"), { contributions: [{ index: 1 }] });
    writeJson(path.join(dir, "upload-tokens.json"), { 2: TOKEN_B });
    assert.equal(await post(`slot=2&file=withdraw_main_0002.zkey`, TOKEN_A), 401, "replayed link token");
    for (const p of ["/../secret.txt", "/%2e%2e/secret.txt", "/..%2fsecret.txt", "/%2e%2e%2f%2e%2e%2fetc%2fpasswd", "/status.json%00", "/%"]) {
      assert.ok([400, 404].includes(await get(p)), p);
    }
    assert.equal(await get("/status.json"), 200);
    assert.equal(safeEq("a".repeat(40), "a".repeat(40)), true);
    assert.equal(safeEq("a".repeat(40), "a".repeat(39)), false);
    assert.equal(safeEq("", ""), false);
  } finally { s.closeAllConnections(); s.close(); fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(pub, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- host.mjs as a process
const ADMIN = "admin-token-for-tests-" + "z".repeat(20);

/** Boot host.mjs on a seeded dir whose beacon is already announced: no circom/snarkjs work, admin endpoints live. */
async function bootHost(port, extraEnv = {}) {
  const data = tmp("host");
  const dir = path.join(data, "ceremony");
  fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, "transcript.json"), { title: "t", dryRun: true, contributions: [{ index: 1, name: "a", circuits: {} }], beaconAnnouncement: { blockNumber: 1, announcedAt: "x" }, beacon: null, final: null });
  const logs = [];
  const { NODE_TEST_CONTEXT, ...parentEnv } = process.env;
  void NODE_TEST_CONTEXT;
  const p = spawn(process.execPath, [path.join(HERE, "host.mjs")], {
    cwd: path.resolve(HERE, ".."),
    env: { ...parentEnv, CEREMONY_DIR: dir, CEREMONY_PUBLIC_DIR: path.join(data, "public"), CEREMONY_PUBLIC_URL: "http://127.0.0.1:" + port, CEREMONY_ADMIN_TOKEN: ADMIN, CEREMONY_BEACON_POLL_S: "3600", PORT: String(port), CEREMONY_LISTEN: "127.0.0.1", ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  p.stdout.on("data", (d) => logs.push(String(d)));
  p.stderr.on("data", (d) => logs.push(String(d)));
  for (let i = 0; i < 300; i++) {
    if (logs.join("").includes('"msg":"ready"')) break;
    await sleep(50);
  }
  const stop = () => { p.kill("SIGTERM"); fs.rmSync(data, { recursive: true, force: true }); };
  return { p, logs, stop, data };
}
const req = (port, method, p, { auth, body } = {}) => fetch(`http://127.0.0.1:${port}${p}`, { method, headers: auth ? { authorization: `Bearer ${auth}` } : {}, body });

test("RT3-CER-04: wrong admin guesses from anyone cannot lock the founder out of /admin", { timeout: 30000 }, async () => {
  const h = await bootHost(3305);
  try {
    for (let i = 0; i < 12; i++) await (await req(3305, "GET", "/admin/status", { auth: "guess-" + i })).text();
    const wrong = await req(3305, "GET", "/admin/status", { auth: "guess-x" });
    assert.equal(wrong.status, 429, "guessing stays rate limited");
    await wrong.text();
    const founder = await req(3305, "GET", "/admin/status", { auth: ADMIN });
    assert.equal(founder.status, 200, "the right token still works while strangers are locked out");
    const s = await founder.json();
    assert.ok(Array.isArray(s.links));
    // The admin token is never accepted from the query string, and never echoed in logs.
    const q = await req(3305, "GET", `/admin/status?token=${ADMIN}`);
    assert.notEqual(q.status, 200);
    await q.text();
    assert.ok(!h.logs.join("").includes(ADMIN), "admin token in logs");
  } finally { h.stop(); }
});

test("RT3-CER-06: a half-sent request is closed quickly (slowloris)", { timeout: 30000 }, async () => {
  const h = await bootHost(3306, { CEREMONY_HEADERS_TIMEOUT_MS: "1000" });
  try {
    const t0 = Date.now();
    const closed = await new Promise((resolve) => {
      const sock = net.connect(3306, "127.0.0.1", () => sock.write("GET /status.json HTTP/1.1\r\nHost: x\r\n"));
      // The server answers 408 and drops the request (Node closes the connection; either event counts).
      sock.on("close", () => resolve(Date.now() - t0));
      sock.on("data", (d) => { if (String(d).startsWith("HTTP/1.1 408")) { resolve(Date.now() - t0); sock.destroy(); } });
      sock.on("error", () => {});
      setTimeout(() => { resolve(-1); sock.destroy(); }, 8000);
    });
    assert.ok(closed > 0 && closed < 5000, `closed after ${closed} ms`);
  } finally { h.stop(); }
});
