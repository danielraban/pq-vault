//! Demonstration attacks on the DKKW25 target-sum Winternitz scheme that
//! `solana-winternitz` 0.3 implements, for education only. Two things:
//!
//! 1. **Key-reuse forgery.** A one-time signature reveals each of the 36 hash
//!    chains at the position of that chain's message digit. From a few
//!    signatures by the same key, an attacker knows the lowest revealed
//!    position per chain and can hash *forward*. To forge a message, search
//!    salts until the message's target-sum digit vector dominates those
//!    positions, then walk each chain forward. The result is a real signature
//!    the genuine verifier accepts. This is exactly what the vault's one-time
//!    rule (tombstones, ledger, history) exists to prevent.
//!
//! 2. **Hash brute force.** Invert truncated Keccak-256 at a small bit width,
//!    to measure this machine's hashes per second and extrapolate to the real
//!    184-bit element and to Grover's square root.
//!
//! The byte layout below is copied from `solana-winternitz` `primitives.rs`.
//! The `oracle` test checks a forged signature against the genuine verifier,
//! so a divergence here is caught, not trusted.

use sha3::{Digest, Keccak256};

pub const PARAMETER_LEN: usize = 18;
pub const ELEMENT_LEN: usize = 23;
pub const CHAINS: usize = 36;
pub const POSITIONS: u8 = 16;
pub const TARGET_SUM: u16 = 297;
pub const SALT_LEN: usize = 21;
pub const MESSAGE_LEN: usize = 32;
pub const PUBLIC_KEY_LEN: usize = ELEMENT_LEN + PARAMETER_LEN; // 41
pub const ELEMENTS_LEN: usize = CHAINS * ELEMENT_LEN; // 828
pub const SIGNATURE_LEN: usize = SALT_LEN + ELEMENTS_LEN; // 849

const ROLE_CHAIN: u8 = 0;
const ROLE_MESSAGE: u8 = 2;

type Element = [u8; ELEMENT_LEN];

fn keccak(parts: &[&[u8]]) -> [u8; 32] {
    let mut h = Keccak256::new();
    for p in parts {
        h.update(p);
    }
    h.finalize().into()
}

/// The 36 four-bit digits of `message` under `salt`, or `None` if they miss
/// the target sum. DKKW25 Construction 6, leaf 0.
fn encode(salt: &[u8; SALT_LEN], parameter: &[u8; PARAMETER_LEN], message: &[u8; MESSAGE_LEN]) -> Option<[u8; CHAINS]> {
    let tweak = [ROLE_MESSAGE, 0, 0, 0, 0]; // role ‖ leaf(0) little-endian
    let digest = keccak(&[salt, parameter, &tweak, message]);
    let mut x = [0u8; CHAINS];
    let mut sum = 0u16;
    for (i, xi) in x.iter_mut().enumerate() {
        *xi = (digest[i / 2] >> (4 * (i % 2))) & 0x0f;
        sum += u16::from(*xi);
    }
    (sum == TARGET_SUM).then_some(x)
}

/// Walk chain `i` from `value` (at position `from`) forward to `to`,
/// applying `to - from` hashes. DKKW25 Construction 2, leaf 0.
fn walk(parameter: &[u8; PARAMETER_LEN], i: u8, from: u8, to: u8, value: &Element) -> Element {
    // buf: parameter(18) ‖ role(1) ‖ leaf_be(4) ‖ chain(1) ‖ position(1) ‖ value(23) = 48
    let mut buf = [0u8; 48];
    buf[..PARAMETER_LEN].copy_from_slice(parameter);
    buf[PARAMETER_LEN] = ROLE_CHAIN;
    // leaf 0: bytes 19..23 already zero
    buf[23] = i;
    buf[25..].copy_from_slice(value);
    for k in from..to {
        buf[24] = k + 1;
        let h = keccak(&[&buf]);
        buf[25..].copy_from_slice(&h[..ELEMENT_LEN]);
    }
    buf[25..].try_into().unwrap()
}

fn split(sig: &[u8; SIGNATURE_LEN]) -> (&[u8; SALT_LEN], &[u8]) {
    sig.split_first_chunk::<SALT_LEN>().unwrap()
}

/// Per chain, the lowest position revealed by any of `signatures` and its
/// value. An attacker can hash forward from each. `digests[j]` is the message
/// `signatures[j]` signed.
pub fn recover(parameter: &[u8; PARAMETER_LEN], signatures: &[[u8; SIGNATURE_LEN]], digests: &[[u8; MESSAGE_LEN]]) -> [(u8, Element); CHAINS] {
    let mut known: [(u8, Element); CHAINS] = [(POSITIONS, [0; ELEMENT_LEN]); CHAINS];
    for (sig, digest) in signatures.iter().zip(digests) {
        let (salt, elements) = split(sig);
        let Some(x) = encode(salt, parameter, digest) else { continue };
        for i in 0..CHAINS {
            if x[i] < known[i].0 {
                let el: Element = elements[i * ELEMENT_LEN..(i + 1) * ELEMENT_LEN].try_into().unwrap();
                known[i] = (x[i], el);
            }
        }
    }
    known
}

/// A reuse forgery in progress. `step` tries a batch of salts; when one is
/// found whose digits all sit at or above the known positions, it assembles
/// and returns a signature the genuine verifier accepts.
pub struct Forge {
    parameter: [u8; PARAMETER_LEN],
    known: [(u8, Element); CHAINS],
    target: [u8; MESSAGE_LEN],
    counter: u128,
    tried: u64,
}

impl Forge {
    pub fn new(verifying_key: &[u8; PUBLIC_KEY_LEN], signatures: &[[u8; SIGNATURE_LEN]], digests: &[[u8; MESSAGE_LEN]], target: [u8; MESSAGE_LEN], salt_base: u128) -> Self {
        let parameter: [u8; PARAMETER_LEN] = verifying_key[ELEMENT_LEN..].try_into().unwrap();
        Self { parameter, known: recover(&parameter, signatures, digests), target, counter: salt_base, tried: 0 }
    }

    pub fn tried(&self) -> u64 {
        self.tried
    }

    /// Try up to `budget` salts. Returns the forged signature on success.
    pub fn step(&mut self, budget: u64) -> Option<[u8; SIGNATURE_LEN]> {
        for _ in 0..budget {
            let mut salt = [0u8; SALT_LEN];
            salt[..16].copy_from_slice(&self.counter.to_le_bytes());
            self.counter = self.counter.wrapping_add(1);
            self.tried += 1;
            let Some(x) = encode(&salt, &self.parameter, &self.target) else { continue };
            if (0..CHAINS).all(|i| x[i] >= self.known[i].0) {
                return Some(self.assemble(&salt, &x));
            }
        }
        None
    }

    fn assemble(&self, salt: &[u8; SALT_LEN], x: &[u8; CHAINS]) -> [u8; SIGNATURE_LEN] {
        let mut sig = [0u8; SIGNATURE_LEN];
        sig[..SALT_LEN].copy_from_slice(salt);
        for i in 0..CHAINS {
            let (pos, val) = &self.known[i];
            let el = walk(&self.parameter, i as u8, *pos, x[i], val);
            sig[SALT_LEN + i * ELEMENT_LEN..SALT_LEN + (i + 1) * ELEMENT_LEN].copy_from_slice(&el);
        }
        sig
    }
}

/// Keccak-256 truncated to the low `bits` of its first bytes, as the scheme
/// truncates its chains. Returns the preimage counter if `keccak(n)` matches
/// `target` in `bits` bits, else keeps counting.
pub struct Brute {
    bits: u32,
    target: [u8; 32],
    counter: u64,
    tried: u64,
}

impl Brute {
    pub fn new(bits: u32, target: [u8; 32], start: u64) -> Self {
        Self { bits, target, counter: start, tried: 0 }
    }

    pub fn tried(&self) -> u64 {
        self.tried
    }

    /// A fresh target: keccak of `secret`, so a preimage is guaranteed to exist.
    pub fn target_for(secret: &[u8]) -> [u8; 32] {
        keccak(&[secret])
    }

    fn matches(&self, h: &[u8; 32]) -> bool {
        let full = (self.bits / 8) as usize;
        if h[..full] != self.target[..full] {
            return false;
        }
        let rem = self.bits % 8;
        rem == 0 || (h[full] ^ self.target[full]) & ((1u8 << rem) - 1) == 0
    }

    /// Try up to `budget` preimages. Returns the matching counter on success.
    pub fn step(&mut self, budget: u64) -> Option<u64> {
        for _ in 0..budget {
            let n = self.counter;
            self.counter = self.counter.wrapping_add(1);
            self.tried += 1;
            if self.matches(&keccak(&[&n.to_le_bytes()])) {
                return Some(n);
            }
        }
        None
    }
}

/// The genuine `solana-winternitz` verifier: the same check the on-chain
/// program runs. Used to prove a forgery is real, not trusted.
pub fn verify(verifying_key: &[u8; PUBLIC_KEY_LEN], digest: &[u8; MESSAGE_LEN], signature: &[u8; SIGNATURE_LEN]) -> bool {
    solana_winternitz::VerifyingKey::from_bytes(verifying_key)
        .verify(digest, &solana_winternitz::Signature::from_bytes(signature))
        .is_ok()
}

fn rng(buf: &mut [u8]) -> Result<(), solana_winternitz::SigningError> {
    getrandom::fill(buf).map_err(solana_winternitz::SigningError::Random)
}

/// A careless victim: one key, `reuses` real signatures over random digests,
/// plus a fresh target digest the key never signed. For the demos.
pub fn gen_victim(reuses: usize) -> (
    [u8; PUBLIC_KEY_LEN],
    Vec<[u8; SIGNATURE_LEN]>,
    Vec<[u8; MESSAGE_LEN]>,
    [u8; MESSAGE_LEN],
) {
    let key = solana_winternitz::hazmat::SecretKey::generate(rng).expect("rng");
    let vk = key.verifying_key().to_bytes();
    let (mut sigs, mut digests) = (vec![], vec![]);
    for _ in 0..reuses {
        let mut d = [0u8; MESSAGE_LEN];
        getrandom::fill(&mut d).expect("rng");
        sigs.push(key.sign_at(0, &d, rng).expect("sign").into_bytes());
        digests.push(d);
    }
    let mut target = [0u8; MESSAGE_LEN];
    getrandom::fill(&mut target).expect("rng");
    (vk, sigs, digests, target)
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::*;
    use wasm_bindgen::prelude::*;

    fn arr<const N: usize>(b: &[u8]) -> Result<[u8; N], JsError> {
        b.try_into().map_err(|_| JsError::new(&format!("expected {N} bytes")))
    }

    /// Pack a victim as vk(41) ‖ target(32) ‖ [digest(32) ‖ sig(849)]×reuses.
    #[wasm_bindgen]
    pub fn gen_victim(reuses: u32) -> Vec<u8> {
        let (vk, sigs, digests, target) = super::gen_victim(reuses as usize);
        let mut out = vk.to_vec();
        out.extend_from_slice(&target);
        for (d, s) in digests.iter().zip(&sigs) {
            out.extend_from_slice(d);
            out.extend_from_slice(s);
        }
        out
    }

    /// The genuine verifier, for the page to confirm a forgery is real.
    #[wasm_bindgen]
    pub fn verify(verifying_key: &[u8], digest: &[u8], signature: &[u8]) -> Result<bool, JsError> {
        Ok(super::verify(&arr(verifying_key)?, &arr(digest)?, &arr(signature)?))
    }

    /// A forgery session the worker drives in batches.
    #[wasm_bindgen]
    pub struct Forger {
        inner: Forge,
    }

    #[wasm_bindgen]
    impl Forger {
        /// `signatures` and `digests` are flat concatenations (849 and 32 bytes each).
        #[wasm_bindgen(constructor)]
        pub fn new(verifying_key: &[u8], signatures: &[u8], digests: &[u8], target: &[u8], salt_base: f64) -> Result<Forger, JsError> {
            let sigs: Vec<[u8; SIGNATURE_LEN]> = signatures.chunks_exact(SIGNATURE_LEN).map(|c| c.try_into().unwrap()).collect();
            let digs: Vec<[u8; MESSAGE_LEN]> = digests.chunks_exact(MESSAGE_LEN).map(|c| c.try_into().unwrap()).collect();
            if sigs.len() != digs.len() || sigs.is_empty() {
                return Err(JsError::new("need one digest per signature"));
            }
            Ok(Forger {
                inner: Forge::new(&arr(verifying_key)?, &sigs, &digs, arr(target)?, salt_base as u128),
            })
        }

        /// Try `budget` salts. Returns the 849-byte signature if found, else empty.
        pub fn step(&mut self, budget: u32) -> Vec<u8> {
            self.inner.step(budget as u64).map(|s| s.to_vec()).unwrap_or_default()
        }

        pub fn tried(&self) -> f64 {
            self.inner.tried() as f64
        }
    }

    #[wasm_bindgen]
    pub struct Bruter {
        inner: Brute,
    }

    #[wasm_bindgen]
    impl Bruter {
        #[wasm_bindgen(constructor)]
        pub fn new(bits: u32, secret: &[u8], start: f64) -> Bruter {
            Bruter { inner: Brute::new(bits, Brute::target_for(secret), start as u64) }
        }

        /// Try `budget` preimages. Returns the counter if found, else -1.
        pub fn step(&mut self, budget: u32) -> f64 {
            self.inner.step(budget as u64).map(|n| n as f64).unwrap_or(-1.0)
        }

        pub fn tried(&self) -> f64 {
            self.inner.tried() as f64
        }
    }
}

#[cfg(test)]
mod tests;
