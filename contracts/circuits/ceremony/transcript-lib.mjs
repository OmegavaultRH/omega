// transcript.json -> transcript.md, and the clean-up of participant receipts (coordinator.mjs accept / render).
//
// Red team RT3-CER-01: a participant writes attestation_NNNN.json (statement, tools, browserVerify) and the name inside
// their zkey. Those strings used to be copied into transcript.md as they were, so a line break (\n, a lone \r, U+2028)
// could add a fake "## Random beacon" or "## Final keys" section to the public record. Now every value that is not
// produced by this tool is reduced to one line of plain text (mdText) or a quoted block (mdQuote), and receipts are
// cleaned before they enter transcript.json (receiptFields).
import { prettyHash } from "./lib.mjs";

/** Every character that ends a line somewhere (CommonMark: \n, \r; Unicode: NEL, LS, PS) or is a control character. */
const BREAKS = /\r\n|[\r\n\u0085\u2028\u2029]/g;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

/** One line of plain text: no breaks or control characters; link, HTML, code and table characters escaped; at most `max` chars. */
export function mdText(v, max = 200) {
  const s = String(v ?? "").replace(BREAKS, " ").replace(CONTROL, "").replace(/\s+/g, " ").trim().slice(0, max);
  return s.replace(/[\\`[\]<>|]/g, (c) => `\\${c}`);
}

/** Text inside a `code span`: one line, no backticks or pipes (escapes do not work inside code spans). */
export function mdCode(v, max = 200) {
  return String(v ?? "").replace(BREAKS, " ").replace(CONTROL, "").replace(/[`|]/g, "").replace(/\s+/g, " ").trim().slice(0, max);
}

/** A block quote: every line starts with "> " (so no line can become a heading, table, fence or list). */
export function mdQuote(v, max = 1000) {
  const lines = String(v ?? "").slice(0, max).split(BREAKS);
  return lines.map((l) => `> ${mdText(l, max)}`).join("\n");
}

const hexOnly = (h) => (typeof h === "string" && /^[0-9a-f]{16,256}$/.test(h) ? h : null);
const isoTime = (s) => (typeof s === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/.test(s) ? s : null);

/** The receipt fields the transcript keeps, each bounded and typed. */
export function receiptFields(att) {
  const st = typeof att?.statement === "string" ? att.statement.replace(/\r\n?/g, "\n").replace(/[\u0085\u2028\u2029]/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "").trim().slice(0, 1000) : "";
  const sj = att?.tools?.snarkjs;
  const th = att?.tools?.threads;
  return {
    statement: st || null,
    tools: { snarkjs: typeof sj === "string" && /^[0-9A-Za-z.+-]{1,32}$/.test(sj) ? sj : "?", threads: Number.isInteger(th) && th >= 1 && th <= 1024 ? th : null },
    browserVerify: att?.browserVerify ? { ok: att.browserVerify.ok === true, at: isoTime(att.browserVerify.at) } : null,
  };
}

function hashBlock(h) {
  const x = hexOnly(h);
  return x ? prettyHash(x).replace(/^/gm, "  ") : "  (not a hex hash)";
}

export function renderMd(t) {
  const T = mdText;
  const C = mdCode;
  const L = [];
  L.push(`# ${T(t.title)}${t.dryRun ? " (DRY RUN - not a trusted setup)" : ""}`, "");
  L.push(`Transcript schema \`${C(t.schema)}\`. Created ${T(t.createdAt)}. Tools: snarkjs ${T(t.tools?.snarkjs)}, ${T(t.tools?.circom)}, circomlib ${T(t.tools?.circomlib)}, node ${T(t.tools?.node)}.`, "");
  L.push("## Phase 1", "", `\`${C(t.phase1?.file)}\` (2^${Number(t.phase1?.power) || "?"}), blake2b:`, "", "```", hexOnly(t.phase1?.blake2b) ?? "(not a hex hash)", "```", "", `Published hash: ${T(t.phase1?.hashSource, 400)}`, "");
  L.push("## Circuits", "", "| Circuit | Source | r1cs sha256 | Circuit hash (blake2b) | Initial zkey blake2b |", "| --- | --- | --- | --- | --- |");
  for (const [id, c] of Object.entries(t.circuits ?? {}))
    L.push(`| ${T(id)} | \`${C(c.source)}\` | \`${C(c.r1csSha256)}\` | \`${C(c.circuitHash).slice(0, 32)}…\` | \`${C(c.initialZkey?.blake2b).slice(0, 32)}…\` |`);
  L.push("", "## Contributions (in order)", "");
  if (!t.contributions?.length) L.push("None yet.");
  for (const p of t.contributions ?? []) {
    const how = p.method === "browser" ? `browser page (snarkjs ${T(p.tools?.snarkjs ?? "?", 32)}, ${Number.isInteger(p.tools?.threads) ? p.tools.threads : "?"} thread(s))` : p.method === "cli" ? "command line (contribute.mjs)" : null;
    L.push(`### #${Number(p.index) || "?"} — ${T(p.name, 80)}`, "", `Accepted ${T(p.acceptedAt, 40)}.${how ? ` Contributed with the ${how}.` : ""}${p.attestation ? ` Attestation: ${T(p.attestation, 300)}` : ""}`, "");
    if (p.statement) L.push(mdQuote(p.statement), "");
    if (p.browserVerify) L.push(`In-browser \`zkey verify\` by the participant: ${p.browserVerify.ok === true ? "passed" : "FAILED"} (${T(p.browserVerify.at, 40)}).`, "");
    for (const r of p.receipts || []) L.push(`Receipt: \`${C(r.file)}\` (sha256 \`${C(r.sha256).slice(0, 16)}…\`)`, "");
    for (const u of p.publications || []) L.push(`Public post: ${T(u.url || "", 300)}${u.statement ? ` — ${T(u.statement, 500)}` : ""} (recorded ${T(u.addedAt, 40)})`, "");
    for (const [id, c] of Object.entries(p.circuits ?? {})) {
      L.push(`- ${T(id)} (name in zkey: "${T(c.nameInZkey, 80)}")`, "", "  ```", hashBlock(c.contributionHash), "  ```", "");
    }
  }
  if (t.beaconAnnouncement) {
    const a = t.beaconAnnouncement;
    L.push("## Random beacon", "", `Announced ${T(a.announcedAt, 40)}, after contribution #${Number(a.afterContribution) || "?"}: hash of Ethereum mainnet block **${Number(a.blockNumber) || "?"}**${a.headAtAnnouncement ? ` (chain head was ${Number(a.headAtAnnouncement)})` : ""}.`, "");
  }
  if (t.beacon) {
    L.push(`Block hash \`${C(t.beacon.blockHash, 80)}\`, 2^${Number(t.beacon.iterationsExp) || "?"} SHA-256 iterations (snarkjs \`zkey beacon\`). Applied ${T(t.beacon.appliedAt, 40)}.`, "");
    for (const [id, c] of Object.entries(t.beacon.circuits ?? {})) L.push(`- ${T(id)} beacon contribution hash`, "", "  ```", hashBlock(c.contributionHash), "  ```", "");
  }
  if (t.final) {
    L.push("## Final keys", "", "| Circuit | final zkey sha256 | vkey sha256 | Verifier | verifier sha256 |", "| --- | --- | --- | --- | --- |");
    for (const [id, f] of Object.entries(t.final))
      L.push(`| ${T(id)} | \`${C(f.zkey?.sha256)}\` | \`${C(f.vkey?.sha256)}\` | ${T(f.verifier?.contract)} | \`${C(f.verifier?.sha256)}\` |`);
    L.push("", `Finalized ${T(t.finalizedAt, 40)}.`, "");
  }
  L.push("## Verify it yourself", "", "```sh", "cd contracts/circuits && npm ci && node ceremony/fetch-ptau.mjs", "node ceremony/verify.mjs <ceremony dir> --rpc <any Ethereum mainnet RPC URL>", "```", "");
  return L.join("\n");
}
