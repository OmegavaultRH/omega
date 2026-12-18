// LOCAL ESTIMATE ONLY. Runs the verifier wasm (instrumented by ../../tools/ink-meter) in Node with
// stubbed Stylus host functions and reports executed wasm ops and Stylus ink according to nitro's
// pricing_v1 table. Host-I/O ink, memory pricing, program init and the EVM CALL are not modelled
// by the instrumentation; see docs/pq-feasibility-report.md for how the total is estimated.
//
// usage: node bench/ink-estimate.mjs <instrumented.wasm> [vectors.json]
import { readFileSync } from 'node:fs';

const [wasmPath, vecPath = new URL('../vectors/noble-mldsa65.json', import.meta.url).pathname] = process.argv.slice(2);
const SELECTOR_VERIFY = 'de8f50a1'; // cast sig "verify(bytes,bytes,bytes)"
const INK_PER_GAS = 10000n; // ArbWasm.inkPrice() on Robinhood Chain 4663 and 46630 (2026-12-14)

const word = (n) => n.toString(16).padStart(64, '0');
function encodeBytes3(a, b, c) {
  const parts = [a, b, c];
  let head = '', tail = '', off = 32 * 3;
  for (const p of parts) {
    head += word(off);
    const padded = p + '0'.repeat((64 - (p.length % 64)) % 64);
    tail += word(p.length / 2) + padded;
    off += 32 + padded.length / 2;
  }
  return Buffer.from(SELECTOR_VERIFY + head + tail, 'hex');
}

const mod = new WebAssembly.Module(readFileSync(wasmPath));
const vectors = JSON.parse(readFileSync(vecPath, 'utf8')).vectors;
const pick = ['valid-digest32-k0', 'valid-digest32-k3', 'valid-1024-k1', 'neg-bitflip-sig-100', 'neg-wrong-msg', 'neg-sig-truncated'];
const rows = [];
for (const id of pick) {
  const v = vectors.find((x) => x.id === id);
  const calldata = encodeBytes3(v.pk, v.msg, v.sig);
  let mem, result = null, grows = 0;
  const hooks = {
    read_args: (ptr) => new Uint8Array(mem.buffer).set(calldata, ptr),
    write_result: (ptr, len) => { result = Buffer.from(new Uint8Array(mem.buffer, ptr, len)); },
    storage_flush_cache: () => {},
    pay_for_memory_grow: (pages) => { grows += pages; },
    msg_reentrant: () => 0,
    msg_value: (ptr) => new Uint8Array(mem.buffer).fill(0, ptr, ptr + 32),
  };
  const inst = new WebAssembly.Instance(mod, { vm_hooks: hooks });
  mem = inst.exports.memory;
  const initialPages = mem.buffer.byteLength / 65536;
  const status = inst.exports.user_entrypoint(calldata.length);
  const ok = result && result.length === 32 ? result[31] === 1 : null;
  const ink = inst.exports.__ink ? BigInt(inst.exports.__ink.value) : null;
  const ops = inst.exports.__ops ? BigInt(inst.exports.__ops.value) : null;
  if (ok !== v.expected) throw new Error(`${id}: wasm returned ${ok}, expected ${v.expected}`);
  rows.push({ id, expected: v.expected, status, calldataBytes: calldata.length, wasmOps: ops?.toString(),
    ink: ink?.toString(), opcodeGas: ink !== null ? (ink / INK_PER_GAS).toString() : null,
    initialPages, grownPages: grows, finalPages: mem.buffer.byteLength / 65536 });
}
console.table(rows);
