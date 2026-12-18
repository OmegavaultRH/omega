//! Chain-independent verification core. Compiled identically for native tests and wasm.

use fips204::ml_dsa_65;
use fips204::traits::{SerDes, Verifier};

/// FIPS 204 parameter set identifier exposed on-chain.
pub const PARAMETER_SET: u8 = 65;
/// ML-DSA-65 encoded public key length (FIPS 204 Table 2).
pub const PK_LEN: usize = ml_dsa_65::PK_LEN; // 1952
/// ML-DSA-65 encoded signature length (FIPS 204 Table 2).
pub const SIG_LEN: usize = ml_dsa_65::SIG_LEN; // 3309
/// Upper bound on message length. OMEGA signs a 32-byte EIP-712-style digest; the bound exists
/// to keep hashing cost predictable if the verifier is called by other contracts.
pub const MAX_MESSAGE_LEN: usize = 1024;
/// FIPS 204 context string `ctx` (<= 255 bytes). Must match packages/crypto (docs/key-lifecycle.md).
pub const OMEGA_CONTEXT: &[u8] = b"OMEGA/PQVAULT/v1";

const _: () = assert!(PK_LEN == 1952);
const _: () = assert!(SIG_LEN == 3309);
const _: () = assert!(OMEGA_CONTEXT.len() <= 255);

/// Pure ML-DSA-65 verify with an explicit context. Returns false for any malformed input.
pub fn verify_with_ctx(pubkey: &[u8], message: &[u8], signature: &[u8], ctx: &[u8]) -> bool {
    if pubkey.len() != PK_LEN || signature.len() != SIG_LEN || ctx.len() > 255 {
        return false;
    }
    let pk_arr: &[u8; PK_LEN] = match pubkey.try_into() {
        Ok(a) => a,
        Err(_) => return false,
    };
    let sig_arr: &[u8; SIG_LEN] = match signature.try_into() {
        Ok(a) => a,
        Err(_) => return false,
    };
    let pk = match ml_dsa_65::PublicKey::try_from_bytes(*pk_arr) {
        Ok(pk) => pk,
        Err(_) => return false,
    };
    pk.verify(message, sig_arr, ctx)
}

/// The OMEGA entry point: fixed context and bounded message length.
pub fn verify_omega(pubkey: &[u8], message: &[u8], signature: &[u8]) -> bool {
    if message.len() > MAX_MESSAGE_LEN {
        return false;
    }
    verify_with_ctx(pubkey, message, signature, OMEGA_CONTEXT)
}
