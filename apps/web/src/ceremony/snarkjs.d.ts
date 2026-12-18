// Minimal typings for the parts of snarkjs 0.7.6 / ffjavascript 0.2.63 the ceremony worker uses.
declare module 'snarkjs' {
  export interface MemFile {
    type: 'mem';
    data?: Uint8Array;
  }
  export interface Logger {
    info(...a: unknown[]): void;
    warn(...a: unknown[]): void;
    error(...a: unknown[]): void;
    debug(...a: unknown[]): void;
  }
  export const zKey: {
    contribute(oldZkey: MemFile, newZkey: MemFile, name: string, entropy: string, logger?: Logger): Promise<Uint8Array>;
    verifyFromR1cs(r1cs: MemFile, ptau: MemFile, zkey: MemFile, logger?: Logger): Promise<boolean>;
    verifyFromInit(init: MemFile, ptau: MemFile, zkey: MemFile, logger?: Logger): Promise<boolean>;
  };
}
declare module 'ffjavascript' {
  export function buildBn128(singleThread?: boolean): Promise<unknown>;
}
