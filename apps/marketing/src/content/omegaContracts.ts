/**
 * Omega's contracts on Robinhood Chain mainnet (4663), deployed by the founder: the core set on 2026-12-15 from plan
 * 0xe5ce27c7…6ea1e9 (contracts/deployments/4663/omega.json) and the swap router on 2026-12-16
 * (contracts/deployments/4663/swaprouter.json). test/omegaContracts.test.ts keeps them equal to those files.
 */
export const OMEGA_CONTRACTS_4663: readonly { name: string; key: string; address: string; what: string; deployed?: string }[] = [
  { name: 'OmegaFeeConfig', key: 'feeConfig', address: '0x63380b032F05Cfe174beb0e70C843870C8F67aD2', what: 'The fee table: every Omega fee, never above 1%.' },
  { name: 'FeeCollector', key: 'feeCollector', address: '0x94A4c869f80da278305D91D6D46985E10A89CD82', what: 'Where every Omega product fee arrives.' },
  { name: 'RevenueRouter', key: 'revenueRouter', address: '0xa18CD8eb2505fa957Fd4B32a5fB21ca21E0293e2', what: 'Splits fees 40 / 50 / 10, fixed in code.' },
  { name: 'OmegaVaultFactory', key: 'vaultFactory', address: '0x7F9886a33174c28678Ada1AAc27CB648c80aa331', what: 'Creates post-quantum vaults. No admin.' },
  { name: 'MLDSA65Verifier', key: 'mldsaVerifier', address: '0x51Fa24fa41d02C2d8E275a6C419953317CCF7a1E', what: 'Checks ML-DSA-65 signatures on chain.' },
  { name: 'OmegaSwapRouter', key: 'swapRouter', address: '0x87fAC6d157bbBfA79ff2Eaa1e09122e4cbB1058b', what: 'Swaps any token with the Omega fee. Live.', deployed: '2026-12-16' },
  { name: 'OmegaUniversalSwapAdapter', key: 'universalSwapAdapter', address: '0xdD17F1512e0613557eC0df630fC0ecFc8C747250', what: 'The earlier swap adapter. Optional; the app does not use it.' },
];
