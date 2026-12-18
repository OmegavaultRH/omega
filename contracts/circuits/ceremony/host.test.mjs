// Unit tests for the hosted ceremony queue and finish rules (host-lib.mjs).   node --test ceremony/
import test from "node:test";
import assert from "node:assert/strict";
import {
  emptyQueue, addParticipants, pending, openParticipant, skipOpen, markDone, trackOpen, linkList, finishPlan, publicStatus,
  participantLink, tokenId, newToken, cleanName, HOST_SCHEMA, MIN_BLOCKS_AHEAD,
} from "./host-lib.mjs";

let n = 0;
const tok = () => `token-${String(++n).padStart(28, "0")}`;
const T = (over = {}) => ({ title: "t", dryRun: false, contributions: [], beaconAnnouncement: null, beacon: null, final: null, ...over });

test("tokens are 32 url-safe characters and ids are their sha256", () => {
  const t = newToken();
  assert.match(t, /^[A-Za-z0-9_-]{32}$/);
  assert.match(tokenId(t), /^[0-9a-f]{64}$/);
  assert.notEqual(newToken(), t);
});

test("participants are added in order; the first pending one has the turn", () => {
  let { q, added } = addParticipants(emptyQueue(), { names: ["alice", "bob<script>", ""] }, "now", tok);
  assert.equal(added.length, 3);
  assert.deepEqual(q.participants.map((p) => p.name), ["alice", "bobscript", null]);
  assert.equal(openParticipant(q).name, "alice");
  ({ q } = addParticipants(q, { count: 2 }, "now", tok));
  assert.equal(pending(q).length, 5);
  assert.throws(() => addParticipants(q, {}), /names/);
  assert.throws(() => addParticipants(q, { count: 96 }), /100/);
});

test("done participants leave the line; skip moves the open one to the end or drops them", () => {
  let { q } = addParticipants(emptyQueue(), { names: ["a", "b", "c"] }, "now", tok);
  const [a, b, c] = q.participants;
  q = markDone(q, a.id, 1);
  assert.equal(openParticipant(q).id, b.id);
  ({ q } = skipOpen(q));
  assert.deepEqual(pending(q).map((p) => p.name), ["c", "b"]);
  ({ q } = skipOpen(q, { remove: true }));
  assert.deepEqual(pending(q).map((p) => p.name), ["b"]);
  assert.equal(q.participants.find((p) => p.id === c.id).removed, true);
  q = markDone(q, b.id, 2);
  assert.equal(openParticipant(q), null);
  assert.throws(() => skipOpen(q), /nobody/);
  assert.throws(() => markDone(q, "nope", 3), /unknown/);
});

test("trackOpen records when a turn opens and keeps it while the same person waits", () => {
  let { q } = addParticipants(emptyQueue(), { count: 2 }, "now", tok);
  q = trackOpen(q, "t1");
  assert.equal(q.openSince, "t1");
  assert.equal(trackOpen(q, "t2").openSince, "t1");
  q = markDone(q, q.participants[0].id, 1);
  q = trackOpen(q, "t3");
  assert.equal(q.openId, q.participants[1].id);
  assert.equal(q.openSince, "t3");
});

test("links carry the host and the token in the fragment only", () => {
  const l = participantLink("https://app.omegavault.tech/", "https://ceremony.omegavault.tech/", "abc_DEF-123456789012345");
  assert.equal(l, "https://app.omegavault.tech/ceremony?host=https%3A%2F%2Fceremony.omegavault.tech#token=abc_DEF-123456789012345");
  let { q } = addParticipants(emptyQueue(), { names: ["a", "b"] }, "now", tok);
  q = markDone(q, q.participants[0].id, 1);
  const list = linkList(q, "https://app", "https://c");
  assert.deepEqual(list.map((x) => x.state), ["done (#1)", "open (their turn)"]);
  assert.ok(list[1].link.endsWith(`#token=${q.participants[1].token}`));
});

test("public status never holds a token", () => {
  let { q } = addParticipants(emptyQueue(), { names: ["a", "b"] }, "now", tok);
  q = trackOpen(markDone(q, q.participants[0].id, 1), "t");
  const t = T({ contributions: [{ index: 1 }] });
  const s = publicStatus({ t, q, state: "open", publicUrl: "https://c", now: "x" });
  assert.equal(s.schema, HOST_SCHEMA);
  assert.equal(s.nextSlot, 2);
  assert.equal(s.manifest, "round-0001/manifest.json");
  assert.equal(s.open.id, q.participants[1].id);
  assert.deepEqual(s.queue.map((p) => p.slot), [1, null]);
  const text = JSON.stringify(s);
  for (const p of q.participants) assert.ok(!text.includes(p.token));
  const closed = publicStatus({ t: T({ contributions: [{}], beaconAnnouncement: { blockNumber: 7, announcedAt: "a" } }), q, state: "closed", publicUrl: "https://c" });
  assert.equal(closed.manifest, null);
  assert.equal(closed.open, null);
  assert.equal(closed.beacon.blockNumber, 7);
});

test("finish rules: real ceremonies read the block from the chain, >= 300 ahead, finalized", () => {
  const real = T({ contributions: [{}] });
  assert.equal(finishPlan(T(), {}).ok, false);
  assert.match(finishPlan(T({ contributions: [{}], beaconAnnouncement: {} }), {}).error, /already/);
  const ok = finishPlan(real, {}, { defaultRpc: "https://ethereum-rpc.publicnode.com" });
  assert.equal(ok.ok, true);
  assert.equal(ok.plan.blocksAhead, MIN_BLOCKS_AHEAD);
  assert.equal(ok.plan.allowUnfinalized, false);
  assert.match(finishPlan(real, { blocksAhead: 299 }, { defaultRpc: "https://x" }).error, /300/);
  assert.match(finishPlan(real, { blockHash: "0x" + "1".repeat(64) }).error, /real ceremony/);
  assert.match(finishPlan(real, { allowUnfinalized: true }, { defaultRpc: "https://x" }).error, /finality/);
  assert.match(finishPlan(real, { rpc: "http://evil.example" }).error, /https/);
  assert.match(finishPlan(real, { rpc: "not a url" }).error, /RPC/);
});

test("finish rules: dry runs may use a short distance, skip finality, or a synthetic hash", () => {
  const dry = T({ dryRun: true, contributions: [{}] });
  const short = finishPlan(dry, { blocksAhead: 3, allowUnfinalized: true }, { defaultRpc: "https://x" });
  assert.equal(short.ok, true);
  assert.equal(short.plan.allowUnfinalized, true);
  const syn = finishPlan(dry, { blockHash: "0x" + "AB".repeat(32) });
  assert.equal(syn.plan.synthetic, true);
  assert.equal(syn.plan.blockHash, "0x" + "ab".repeat(32));
  assert.equal(syn.plan.blockNumber, 99_999_999);
  assert.match(finishPlan(dry, { blockHash: "0x12" }).error, /64 hex/);
  assert.equal(finishPlan(dry, { rpc: "http://127.0.0.1:8545" }).ok, true);
});

test("names are cleaned like the page does", () => {
  assert.equal(cleanName("  Ana María <b>\u0000 "), "Ana María b");
  assert.equal(cleanName("x".repeat(80)).length, 60);
});
