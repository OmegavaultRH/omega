// Typings for the snarkjs 0.7.6 PLONK calls the privacy prover worker uses (merged with src/ceremony/snarkjs.d.ts).
declare module 'snarkjs' {
  export interface PlonkProofObject {
    A: string[];
    B: string[];
    C: string[];
    Z: string[];
    T1: string[];
    T2: string[];
    T3: string[];
    Wxi: string[];
    Wxiw: string[];
    eval_a: string;
    eval_b: string;
    eval_c: string;
    eval_s1: string;
    eval_s2: string;
    eval_zw: string;
    protocol: string;
    curve: string;
  }
  export const plonk: {
    fullProve(input: Record<string, unknown>, wasm: MemFile | string, zkey: MemFile | string, logger?: Logger): Promise<{ proof: PlonkProofObject; publicSignals: string[] }>;
    verify(vkey: unknown, publicSignals: readonly string[], proof: PlonkProofObject, logger?: Logger): Promise<boolean>;
    exportSolidityCallData(proof: PlonkProofObject, publicSignals: readonly string[]): Promise<string>;
  };
}
