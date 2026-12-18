//! Native-CPU proxy benchmark (NOT chain gas). `cargo run --release --example bench_native`
use omega_mldsa_verifier::verify_omega;
use std::time::Instant;

fn main() {
    let raw = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/vectors/noble-mldsa65.json")).unwrap();
    let j: serde_json::Value = serde_json::from_str(&raw).unwrap();
    for id in ["valid-digest32-k0", "neg-bitflip-sig-100", "neg-sig-truncated"] {
        let v = j["vectors"].as_array().unwrap().iter().find(|v| v["id"] == id).unwrap();
        let pk = hex::decode(v["pk"].as_str().unwrap()).unwrap();
        let msg = hex::decode(v["msg"].as_str().unwrap()).unwrap();
        let sig = hex::decode(v["sig"].as_str().unwrap()).unwrap();
        let expected = v["expected"].as_bool().unwrap();
        for _ in 0..50 {
            assert_eq!(verify_omega(&pk, &msg, &sig), expected);
        }
        let n = 2000u32;
        let t = Instant::now();
        for _ in 0..n {
            std::hint::black_box(verify_omega(std::hint::black_box(&pk), &msg, &sig));
        }
        let per = t.elapsed() / n;
        println!("{id:<22} expected={expected:<5} {:>8.1} us/verify ({n} iters)", per.as_nanos() as f64 / 1000.0);
    }
}
