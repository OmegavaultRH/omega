//! Known-answer and cross-implementation tests for the OMEGA ML-DSA-65 verifier core.
//!
//! * NIST ACVP ML-DSA sigVer (FIPS 204), ML-DSA-65 / external / pure group (15 cases).
//! * @noble/post-quantum generated vectors (independent JS implementation), incl. negatives.
//! * Deterministic pseudo-random garbage inputs must never panic and must return false.
use omega_mldsa_verifier::{verify_omega, verify_with_ctx, MAX_MESSAGE_LEN, OMEGA_CONTEXT, PK_LEN, SIG_LEN};
use serde_json::Value;

fn h(s: &str) -> Vec<u8> {
    hex::decode(s).expect("hex")
}

fn load(name: &str) -> Value {
    let path = format!("{}/vectors/{}", env!("CARGO_MANIFEST_DIR"), name);
    serde_json::from_str(&std::fs::read_to_string(path).expect("read vectors")).expect("json")
}

#[test]
fn acvp_sigver_mldsa65_external_pure() {
    let j = load("acvp-mldsa65-sigver-external-pure.json");
    let tests = j["tests"].as_array().unwrap();
    assert_eq!(tests.len(), 15);
    let (mut pass, mut fail) = (0, 0);
    for t in tests {
        let pk = h(t["pk"].as_str().unwrap());
        let msg = h(t["message"].as_str().unwrap());
        let ctx = h(t["context"].as_str().unwrap());
        let sig = h(t["signature"].as_str().unwrap());
        let expected = t["testPassed"].as_bool().unwrap();
        let got = verify_with_ctx(&pk, &msg, &sig, &ctx);
        assert_eq!(got, expected, "ACVP tcId {} ({})", t["tcId"], t["reason"]);
        if expected { pass += 1 } else { fail += 1 }
    }
    assert_eq!((pass, fail), (3, 12));
}

#[test]
fn acvp_vectors_fail_under_omega_context() {
    // A valid ACVP signature uses a different ctx; the OMEGA entry point must reject it.
    let j = load("acvp-mldsa65-sigver-external-pure.json");
    for t in j["tests"].as_array().unwrap() {
        let pk = h(t["pk"].as_str().unwrap());
        let msg = h(t["message"].as_str().unwrap());
        let sig = h(t["signature"].as_str().unwrap());
        assert!(!verify_omega(&pk, &msg, &sig), "tcId {}", t["tcId"]);
    }
}

#[test]
fn noble_cross_implementation_vectors() {
    let j = load("noble-mldsa65.json");
    assert_eq!(h(j["omegaContextHex"].as_str().unwrap()), OMEGA_CONTEXT);
    assert_eq!(j["maxMessageLen"].as_u64().unwrap() as usize, MAX_MESSAGE_LEN);
    let vs = j["vectors"].as_array().unwrap();
    let mut valid = 0;
    for v in vs {
        let got = verify_omega(
            &h(v["pk"].as_str().unwrap()),
            &h(v["msg"].as_str().unwrap()),
            &h(v["sig"].as_str().unwrap()),
        );
        let expected = v["expected"].as_bool().unwrap();
        assert_eq!(got, expected, "vector {} ({})", v["id"], v["note"]);
        if expected { valid += 1 }
    }
    assert_eq!(vs.len(), 29);
    assert_eq!(valid, 5);
}

#[test]
fn message_bound_is_only_in_omega_wrapper() {
    let j = load("noble-mldsa65.json");
    let v = j["vectors"].as_array().unwrap().iter().find(|v| v["id"] == "neg-msg-too-long").unwrap();
    let (pk, msg, sig) = (h(v["pk"].as_str().unwrap()), h(v["msg"].as_str().unwrap()), h(v["sig"].as_str().unwrap()));
    assert_eq!(msg.len(), MAX_MESSAGE_LEN + 1);
    assert!(verify_with_ctx(&pk, &msg, &sig, OMEGA_CONTEXT), "FIPS 204 valid");
    assert!(!verify_omega(&pk, &msg, &sig), "OMEGA bound rejects");
}

#[test]
fn ctx_longer_than_255_rejected() {
    let j = load("noble-mldsa65.json");
    let v = &j["vectors"][0];
    let (pk, msg, sig) = (h(v["pk"].as_str().unwrap()), h(v["msg"].as_str().unwrap()), h(v["sig"].as_str().unwrap()));
    assert!(verify_with_ctx(&pk, &msg, &sig, OMEGA_CONTEXT));
    assert!(!verify_with_ctx(&pk, &msg, &sig, &[0u8; 256]));
}

#[test]
fn every_single_bit_flip_in_first_signature_bytes_rejected() {
    let j = load("noble-mldsa65.json");
    let v = &j["vectors"][0];
    let (pk, msg, sig) = (h(v["pk"].as_str().unwrap()), h(v["msg"].as_str().unwrap()), h(v["sig"].as_str().unwrap()));
    // c~ is the first 48 bytes (lambda/4 for ML-DSA-65): every bit must matter.
    for byte in 0..48 {
        for bit in 0..8 {
            let mut s = sig.clone();
            s[byte] ^= 1 << bit;
            assert!(!verify_omega(&pk, &msg, &s), "flip {byte}:{bit}");
        }
    }
}

#[test]
fn deterministic_results() {
    let j = load("noble-mldsa65.json");
    for v in j["vectors"].as_array().unwrap() {
        let (pk, msg, sig) = (h(v["pk"].as_str().unwrap()), h(v["msg"].as_str().unwrap()), h(v["sig"].as_str().unwrap()));
        let a = verify_omega(&pk, &msg, &sig);
        let b = verify_omega(&pk, &msg, &sig);
        assert_eq!(a, b);
    }
}

/// xorshift64* - deterministic, test-only.
struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545F4914F6CDD1D)
    }
    fn fill(&mut self, b: &mut [u8]) {
        for x in b.iter_mut() {
            *x = self.next() as u8;
        }
    }
}

#[test]
fn random_garbage_never_panics_and_rejects() {
    let mut r = Rng(0x0BAD_5EED_0BAD_5EED);
    let lens = [0usize, 1, 31, 32, 33, PK_LEN - 1, PK_LEN, PK_LEN + 1, SIG_LEN - 1, SIG_LEN, SIG_LEN + 1, 8192];
    for i in 0..400 {
        let pl = if i % 3 == 0 { PK_LEN } else { lens[(r.next() % lens.len() as u64) as usize] };
        let sl = if i % 2 == 0 { SIG_LEN } else { lens[(r.next() % lens.len() as u64) as usize] };
        let ml = (r.next() % 64) as usize;
        let (mut pk, mut sig, mut msg) = (vec![0u8; pl], vec![0u8; sl], vec![0u8; ml]);
        r.fill(&mut pk);
        r.fill(&mut sig);
        r.fill(&mut msg);
        assert!(!verify_omega(&pk, &msg, &sig));
    }
}

#[test]
fn valid_key_random_signatures_reject() {
    let j = load("noble-mldsa65.json");
    let pk = h(j["vectors"][0]["pk"].as_str().unwrap());
    let mut r = Rng(42);
    for _ in 0..200 {
        let mut sig = vec![0u8; SIG_LEN];
        r.fill(&mut sig);
        assert!(!verify_omega(&pk, &[7u8; 32], &sig));
    }
}

#[test]
fn keygen_and_deterministic_sign_byte_identical_to_noble() {
    // Uses fips204's signer only in tests (the contract build is verify-only).
    use fips204::ml_dsa_65;
    use fips204::traits::{KeyGen, SerDes, Signer};
    let j = load("noble-mldsa65.json");
    let keys = j["keys"].as_array().unwrap();
    assert_eq!(keys.len(), 4);
    for k in keys {
        let seed: [u8; 32] = h(k["seed"].as_str().unwrap()).try_into().unwrap();
        let (pk, sk) = ml_dsa_65::KG::keygen_from_seed(&seed);
        assert_eq!(pk.clone().into_bytes().to_vec(), h(k["pk"].as_str().unwrap()), "pk mismatch");
        let msg = h(k["msg"].as_str().unwrap());
        let sig = sk.try_sign_with_seed(&[0u8; 32], &msg, OMEGA_CONTEXT).unwrap();
        assert_eq!(sig.to_vec(), h(k["detSig"].as_str().unwrap()), "deterministic signature mismatch");
        assert!(verify_omega(&pk.into_bytes(), &msg, &sig));
    }
}
