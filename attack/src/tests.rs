//! The oracle: forged signatures are checked against the genuine
//! `solana-winternitz` verifier. If this crate's reimplementation of the
//! chain walk or the target-sum encode diverged, these forgeries would be
//! rejected and the tests would fail.

use super::*;
use solana_winternitz::{Signature, SigningError, VerifyingKey, hazmat::SecretKey};

fn fill(buf: &mut [u8]) -> Result<(), SigningError> {
    getrandom::fill(buf).map_err(SigningError::Random)
}

/// A one-time key and `k` real signatures over `k` distinct digests.
fn victim(k: usize) -> ([u8; PUBLIC_KEY_LEN], Vec<[u8; SIGNATURE_LEN]>, Vec<[u8; MESSAGE_LEN]>) {
    let key = SecretKey::generate(fill).unwrap();
    let vk = key.verifying_key().to_bytes();
    let mut sigs = vec![];
    let mut digests = vec![];
    for i in 0..k {
        // Distinct messages a careless victim signed with the same key.
        let mut d = [0u8; MESSAGE_LEN];
        d[0] = i as u8 + 1;
        d[1] = 0xaa;
        sigs.push(key.sign_at(0, &d, fill).unwrap().into_bytes());
        digests.push(d);
    }
    (vk, sigs, digests)
}

fn verifies(vk: &[u8; PUBLIC_KEY_LEN], sig: &[u8; SIGNATURE_LEN], digest: &[u8; MESSAGE_LEN]) -> bool {
    VerifyingKey::from_bytes(vk).verify(digest, &Signature::from_bytes(sig)).is_ok()
}

#[test]
fn recover_matches_the_signed_digits() {
    let (vk, sigs, digests) = victim(1);
    let parameter: [u8; PARAMETER_LEN] = vk[ELEMENT_LEN..].try_into().unwrap();
    let known = recover(&parameter, &sigs, &digests);
    // The recovered position of each chain is that chain's digit in the message.
    let salt: [u8; SALT_LEN] = (*split(&sigs[0]).0).into();
    let x = encode(&salt, &parameter, &digests[0]).unwrap();
    for i in 0..CHAINS {
        assert_eq!(known[i].0, x[i], "chain {i}");
    }
}

#[test]
fn reuse_forgery_is_accepted_by_the_real_verifier() {
    // Many reuses so the search is fast in CI; the scheme's own degradation
    // numbers (2x, 3x) are reported in the writeup, not run here.
    let (vk, sigs, digests) = victim(8);
    let target = [0x42u8; MESSAGE_LEN]; // a message the key never signed
    assert!(!digests.contains(&target));
    let mut forge = Forge::new(&vk, &sigs, &digests, target, 1);
    let forged = (0..200).find_map(|_| forge.step(100_000)).expect("forge within budget");
    assert!(verifies(&vk, &forged, &target), "the genuine verifier must accept the forgery");
    assert_ne!(forged, sigs[0]);
    println!("forged a never-signed message from {} reuses in {} salts", digests.len(), forge.tried());
}

#[test]
fn one_signature_cannot_be_forged() {
    // A single honest use: every target-sum digit vector that dominates the
    // one revealed vector must equal it, so no different message is forgeable.
    let (vk, sigs, digests) = victim(1);
    let target = [0x7fu8; MESSAGE_LEN];
    let mut forge = Forge::new(&vk, &sigs, &digests, target, 1);
    assert!(forge.step(2_000_000).is_none(), "one-time use must resist forgery");
}

#[test]
fn brute_finds_a_small_preimage() {
    let target = Brute::target_for(b"quantum vault demo");
    let mut brute = Brute::new(16, target, 0);
    let found = (0..64).find_map(|_| brute.step(1 << 16)).expect("16-bit preimage within budget");
    // The found counter really hashes to the target's first 16 bits.
    let h: [u8; 32] = Keccak256::digest(found.to_le_bytes()).into();
    assert_eq!(h[..2], target[..2]);
}

#[test]
#[ignore = "slow: run with --ignored to measure forge cost"]
fn measure_forge_cost() {
    use std::time::Instant;
    for k in [5usize, 4, 3] {
        let (vk, sigs, digests) = victim(k);
        let target = [0x42u8; MESSAGE_LEN];
        let mut forge = Forge::new(&vk, &sigs, &digests, target, 1);
        let t = Instant::now();
        let forged = loop {
            if let Some(s) = forge.step(1_000_000) {
                break s;
            }
            if forge.tried() > 4_000_000_000 {
                panic!("k={k} over budget");
            }
        };
        assert!(verifies(&vk, &forged, &target));
        let s = t.elapsed().as_secs_f64();
        println!("k={k}: {} salts in {s:.1}s ({:.2}M salt/s)", forge.tried(), forge.tried() as f64 / s / 1e6);
    }
}
