// Pure helpers of the hosted ceremony service (host.mjs): participant queue, links, finish plan, public status.
// No I/O here, so the rules can be unit-tested (host.test.mjs). See docs/ceremony.md, "Founder runbook".
import crypto from "node:crypto";

/** Public status file of the hosted service (<public dir>/status.json), read by /ceremony (apps/web/src/ceremony/protocol.ts HostStatus). */
export const HOST_SCHEMA = "omega-ceremony-host/v1";
/** Smallest distance between the chain head and the announced beacon block in a real ceremony (about 1 hour). */
export const MIN_BLOCKS_AHEAD = 300;

/** Upload token: 24 random bytes, base64url (32 characters; the page accepts [A-Za-z0-9_-]{16,128}). */
export const newToken = () => crypto.randomBytes(24).toString("base64url");
/** Public id of a participant: sha256(token) hex. Publishing it reveals nothing about the token. */
export const tokenId = (token) => crypto.createHash("sha256").update(token).digest("hex");

/** Same rule as the page (apps/web/src/ceremony/protocol.ts cleanName): printable, short. */
export function cleanName(s) {
  return String(s ?? "").replace(/[^\p{L}\p{N} ._@()'-]/gu, "").trim().slice(0, 60);
}

export const emptyQueue = () => ({ participants: [], openId: null, openSince: null, lastResult: null, finish: null, final: null });

/**
 * Add participants (one per name, or `count` unnamed). Order of creation is the order of turns.
 * Returns { q, added }. Never more than 100 participants in total.
 */
export function addParticipants(q, { count, names } = {}, now = new Date().toISOString(), mkToken = newToken) {
  const list = Array.isArray(names) && names.length ? names.map((n) => cleanName(n) || null) : Array.from({ length: Number(count) || 0 }, () => null);
  if (!list.length) throw new Error("give names: [\"alice\", ...] or count: N");
  if (q.participants.length + list.length > 100) throw new Error("at most 100 participants");
  const added = list.map((name) => {
    const token = mkToken();
    return { id: tokenId(token), token, name, addedAt: now, slot: null, removed: false };
  });
  return { q: { ...q, participants: [...q.participants, ...added] }, added };
}

/** Participants still waiting for their turn, in order. */
export const pending = (q) => q.participants.filter((p) => p.slot == null && !p.removed);
/** Whose turn it is (null if nobody is waiting). */
export const openParticipant = (q) => pending(q)[0] ?? null;

/** The open participant did not show up: move them to the end of the line (or drop them with remove). */
export function skipOpen(q, { remove = false } = {}) {
  const open = openParticipant(q);
  if (!open) throw new Error("nobody is waiting");
  const rest = q.participants.filter((p) => p !== open);
  const moved = remove ? { ...open, removed: true } : open;
  return { q: { ...q, participants: [...rest, moved], openId: null, openSince: null }, skipped: open.id };
}

export function markDone(q, id, slot) {
  if (!q.participants.some((p) => p.id === id)) throw new Error("unknown participant");
  return { ...q, participants: q.participants.map((p) => (p.id === id ? { ...p, slot } : p)), openId: null, openSince: null };
}

/** Record when the current turn opened (for the status page). */
export function trackOpen(q, now = new Date().toISOString()) {
  const open = openParticipant(q);
  if ((open?.id ?? null) === q.openId) return q;
  return { ...q, openId: open?.id ?? null, openSince: open ? now : null };
}

/**
 * Public name recorded for an accepted contribution (red team RT3-CER-02). The founder vets the people behind each
 * link, so a name the founder gave the link always wins over the name typed into the page (the receipt). An unnamed
 * link may choose its name, but never one the founder gave another link or one already in the transcript.
 */
export function recordedName({ q, open, receiptName, slot, recorded = [] }) {
  if (open?.name) return open.name;
  const chosen = cleanName(receiptName);
  const taken = new Set([...q.participants.filter((p) => p !== open && p.name).map((p) => p.name), ...recorded].map((n) => cleanName(n).toLowerCase()));
  return chosen && !taken.has(chosen.toLowerCase()) ? chosen : `participant-${slot}`;
}

export function participantLink(appUrl, publicUrl, token) {
  return `${appUrl.replace(/\/+$/, "")}/ceremony?host=${encodeURIComponent(publicUrl.replace(/\/+$/, ""))}#token=${token}`;
}

/** Founder view of the queue: position, name, state and the private link. */
export function linkList(q, appUrl, publicUrl) {
  const order = [...q.participants.filter((p) => p.slot != null).sort((a, b) => a.slot - b.slot), ...pending(q), ...q.participants.filter((p) => p.slot == null && p.removed)];
  return order.map((p, i) => ({
    position: i + 1,
    name: p.name,
    id: p.id.slice(0, 12),
    state: p.slot != null ? `done (#${p.slot})` : p.removed ? "removed" : p === openParticipant(q) ? "open (their turn)" : "waiting",
    link: participantLink(appUrl, publicUrl, p.token),
  }));
}

/**
 * Validate a finish request (announce → beacon → finalize). Real ceremonies: the block must be at least
 * MIN_BLOCKS_AHEAD ahead of the head, read from an RPC, and the beacon waits for finality. Dry runs may use a short
 * distance, skip finality, or a synthetic block hash (no network).
 */
export function finishPlan(t, body = {}, { defaultRpc } = {}) {
  if (!t.contributions?.length) return { ok: false, error: "no contribution has been accepted yet" };
  if (t.beaconAnnouncement || t.beacon) return { ok: false, error: "the beacon is already announced" };
  const rpc = body.rpc ?? defaultRpc;
  const blocksAhead = body.blocksAhead === undefined ? MIN_BLOCKS_AHEAD : Number(body.blocksAhead);
  if (!Number.isInteger(blocksAhead) || blocksAhead < 1 || blocksAhead > 100_000) return { ok: false, error: "blocksAhead must be a whole number" };
  const synthetic = body.blockHash !== undefined;
  if (!t.dryRun) {
    if (synthetic) return { ok: false, error: "a block hash cannot be given in a real ceremony: it is read from the chain" };
    if (body.allowUnfinalized) return { ok: false, error: "a real ceremony always waits for finality" };
    if (blocksAhead < MIN_BLOCKS_AHEAD) return { ok: false, error: `the beacon block must be at least ${MIN_BLOCKS_AHEAD} blocks (about 1 hour) ahead` };
  }
  if (synthetic) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(String(body.blockHash))) return { ok: false, error: "blockHash must be 0x + 64 hex" };
    const blockNumber = body.blockNumber === undefined ? 99_999_999 : Number(body.blockNumber);
    if (!Number.isInteger(blockNumber) || blockNumber <= 0) return { ok: false, error: "blockNumber must be a positive whole number" };
    return { ok: true, plan: { synthetic: true, blockHash: String(body.blockHash).toLowerCase(), blockNumber, rpc: null, blocksAhead: null, allowUnfinalized: false } };
  }
  let u;
  try { u = new URL(String(rpc)); } catch { return { ok: false, error: "rpc must be an Ethereum mainnet JSON-RPC URL" }; }
  if (u.protocol !== "https:" && !(t.dryRun && /^(127\.0\.0\.1|localhost)$/.test(u.hostname))) return { ok: false, error: "rpc must use https" };
  return { ok: true, plan: { synthetic: false, rpc: u.href, blocksAhead, allowUnfinalized: !!(t.dryRun && body.allowUnfinalized), blockHash: null, blockNumber: null } };
}

/** What the public status.json says. Holds ids (sha256 of tokens) and names, never a token. */
export function publicStatus({ t, q, state, message = null, beaconMessage = null, publicUrl, contact = null, now = new Date().toISOString() }) {
  const k = t ? t.contributions.length : 0;
  const open = openParticipant(q);
  const done = q.participants.filter((p) => p.slot != null).sort((a, b) => a.slot - b.slot);
  return {
    schema: HOST_SCHEMA,
    title: t?.title ?? null,
    dryRun: !!t?.dryRun,
    status: state,
    message,
    contributions: k,
    nextSlot: k + 1,
    manifest: t && !t.beaconAnnouncement && !t.beacon ? `round-${String(k).padStart(4, "0")}/manifest.json` : null,
    open: open && state !== "closed" && state !== "final" ? { id: open.id, name: open.name, since: q.openSince } : null,
    queue: [...done, ...pending(q)].map((p) => ({ id: p.id, name: p.name, slot: p.slot })),
    lastResult: q.lastResult,
    beacon: t?.beaconAnnouncement
      ? { blockNumber: t.beaconAnnouncement.blockNumber, announcedAt: t.beaconAnnouncement.announcedAt, applied: !!t.beacon, blockHash: t.beacon?.blockHash ?? null, synthetic: !!q.finish?.synthetic, waiting: beaconMessage }
      : null,
    final: t?.final && q.final ? { verify: q.final.verify, archive: q.final.archive, verifiers: Object.values(t.final).map((f) => `final/${f.verifier.file.split("/").pop()}`), transcript: "transcript.md" } : null,
    publicUrl,
    contact,
    updatedAt: now,
  };
}
