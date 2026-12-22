// The two calls the MCP's local privacy prover uses (snarkjs 0.7.6, ffjavascript 0.2.63), as in the extension
// (apps/extension/src/ui/privacy/snarkjs.d.ts). Proof and signal shapes are checked in @omega/privacy.
declare module 'snarkjs' {
  export const plonk: {
    fullProve(input: Record<string, unknown>, wasm: { type: 'mem'; data: Uint8Array }, zkey: { type: 'mem'; data: Uint8Array }): Promise<{ proof: unknown; publicSignals: string[] }>;
    verify(vkey: unknown, publicSignals: readonly string[], proof: unknown): Promise<boolean>;
  };
}
declare module 'ffjavascript' {
  export function buildBn128(singleThread?: boolean): Promise<unknown>;
}
