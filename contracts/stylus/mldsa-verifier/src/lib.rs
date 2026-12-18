//! OMEGA ML-DSA-65 verifier (FIPS 204) for Arbitrum Stylus.
//!
//! * Verify only. Holds no keys and no storage. Pure function of its inputs.
//! * Underlying implementation: `fips204 = 0.5.0` (integritychain, MIT OR Apache-2.0, `no_std`, no heap).
//!   That crate has NOT been independently audited (see docs/adr/ADR-001-pq-vault.md).
//! * Pure ML-DSA ("external" interface, FIPS 204 Algorithm 3) with a fixed OMEGA context string,
//!   so a signature produced for OMEGA cannot be replayed into another protocol that uses an empty
//!   or different context, and vice versa.
//! * Strict length checks happen before any parsing; wrong lengths return `false`, never revert.
#![cfg_attr(not(any(test, feature = "export-abi")), no_main)]
extern crate alloc;

pub mod core_verify;

use alloc::vec::Vec;
use stylus_sdk::{abi::Bytes, prelude::*};

pub use core_verify::{
    verify_omega, verify_with_ctx, MAX_MESSAGE_LEN, OMEGA_CONTEXT, PARAMETER_SET, PK_LEN, SIG_LEN,
};

#[storage]
#[entrypoint]
pub struct MlDsaVerifier {}

#[public]
impl MlDsaVerifier {
    /// Returns true iff `signature` is a valid ML-DSA-65 signature by `pubkey` over `message`
    /// under context string `OMEGA_CONTEXT`. Any length mismatch or malformed encoding returns false.
    pub fn verify(&self, pubkey: Bytes, message: Bytes, signature: Bytes) -> bool {
        verify_omega(&pubkey, &message, &signature)
    }

    /// FIPS 204 parameter set identifier (65 = ML-DSA-65).
    #[selector(name = "parameterSet")]
    pub fn parameter_set(&self) -> u8 {
        PARAMETER_SET
    }

    /// The fixed FIPS 204 context string the verifier uses.
    pub fn context(&self) -> Bytes {
        Bytes::from(Vec::from(OMEGA_CONTEXT))
    }
}

#[cfg(all(test, feature = "stylus-test"))]
mod contract_tests {
    //! Exercises the contract surface (ABI-level types) in the Stylus TestVM.
    use super::*;
    use stylus_sdk::testing::*;

    fn h(s: &str) -> Vec<u8> {
        hex::decode(s).unwrap()
    }

    #[test]
    fn contract_verify_accepts_and_rejects() {
        let raw = include_str!("../vectors/noble-mldsa65.json");
        let j: serde_json::Value = serde_json::from_str(raw).unwrap();
        let vm = TestVM::default();
        let c = MlDsaVerifier::from(&vm);
        let mut n = 0;
        for v in j["vectors"].as_array().unwrap() {
            let got = c.verify(
                Bytes::from(h(v["pk"].as_str().unwrap())),
                Bytes::from(h(v["msg"].as_str().unwrap())),
                Bytes::from(h(v["sig"].as_str().unwrap())),
            );
            assert_eq!(got, v["expected"].as_bool().unwrap(), "{}", v["id"]);
            n += 1;
        }
        assert_eq!(n, 29);
    }

    #[test]
    fn contract_metadata() {
        let vm = TestVM::default();
        let c = MlDsaVerifier::from(&vm);
        assert_eq!(c.parameter_set(), 65);
        assert_eq!(c.context().to_vec(), OMEGA_CONTEXT.to_vec());
    }
}
