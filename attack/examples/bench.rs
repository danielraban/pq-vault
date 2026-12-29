//! Measure this machine's hashrate and forge cost. Not a test; run manually.
use sha3::{Digest, Keccak256};
use std::time::Instant;

fn main() {
    let t = Instant::now();
    let n = 20_000_000u64;
    let mut buf = [0u8; 48];
    let mut acc = 0u8;
    for i in 0..n {
        buf[..8].copy_from_slice(&i.to_le_bytes());
        let h: [u8; 32] = Keccak256::digest(buf).into();
        acc ^= h[0];
    }
    let hps = n as f64 / t.elapsed().as_secs_f64();
    println!("keccak: {:.2}M hash/s (acc {acc})", hps / 1e6);
    println!("184-bit element preimage: 2^184 / rate = {:.2e} years", 2f64.powi(184) / hps / 3.15e7);
    println!("Grover (2^92 effective):  {:.2e} years", 2f64.powi(92) / hps / 3.15e7);
}
