// The two calls the extension's privacy prover worker uses (snarkjs 0.7.6, ffjavascript 0.2.63). The proof and signal
// shapes are checked in @omega/privacy (proverWorker.ts, proof.ts).
declare module 'snarkjs' {
  export const plonk: {
    fullProve(input: Record<string, unknown>, wasm: { type: 'mem'; data: Uint8Array }, zkey: { type: 'mem'; data: Uint8Array }): Promise<{ proof: unknown; publicSignals: string[] }>;
    verify(vkey: unknown, publicSignals: readonly string[], proof: unknown): Promise<boolean>;
  };
}
declare module 'ffjavascript' {
  export function buildBn128(singleThread?: boolean): Promise<unknown>;
}
