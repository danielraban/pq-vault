//! Client side of pq-vault: deterministic one-time keys from one seed,
//! vault addresses, signing and instruction data. Compiles natively (CLI,
//! tests) and to WASM (web app), so every client hashes the same way.
//!
//! Key `i` comes from `seed`: its chain starts and parameter are a Keccak-256
//! counter stream over `"pq-vault/key" ‖ seed ‖ i`. Signing salts come from
//! `"pq-vault/salt" ‖ seed ‖ i ‖ digest`, so signing the same digest twice
//! gives the same signature (safe retries) and needs no saved state. Signing
//! two *different* digests with one index lets anyone forge: callers must
//! keep one digest per index (the CLI and web app record it).

use pq_vault_interface::{CLOSE, LEAF_LEN, OPEN, SPLIT, VAULT_SEED};
use sha3::{Digest, Keccak256};
use solana_address::Address;
use solana_winternitz::{PUBLIC_KEY_LEN, SIGNATURE_LEN, SigningError, hazmat::SecretKey};

pub use pq_vault_interface::{close_digest, split_digest};

/// Devnet deployment. Mainnet will get its own frozen program ID.
pub const PROGRAM_ID: &str = "4ukQLsjHRwpygSiYqSoHobE9rTC9kokimZV1Wt2ANk5s";

pub type Key = [u8; PUBLIC_KEY_LEN];
pub type Sig = [u8; SIGNATURE_LEN];

/// A Keccak-256 counter stream over `prefix`, as a CSPRNG fill callback.
fn stream(prefix: Vec<u8>) -> impl FnMut(&mut [u8]) -> Result<(), SigningError> {
    let mut counter = 0u64;
    move |buf| {
        for chunk in buf.chunks_mut(32) {
            let block = Keccak256::new()
                .chain_update(&prefix)
                .chain_update(counter.to_le_bytes())
                .finalize();
            chunk.copy_from_slice(&block[..chunk.len()]);
            counter += 1;
        }
        Ok(())
    }
}

fn prefix(tag: &[u8], seed: &[u8; 32], index: u32, extra: &[u8]) -> Vec<u8> {
    [tag, seed, &index.to_le_bytes(), extra].concat()
}

fn secret(seed: &[u8; 32], index: u32) -> SecretKey {
    // The stream never fails, so generation cannot fail.
    SecretKey::generate(stream(prefix(b"pq-vault/key", seed, index, &[]))).expect("keccak stream")
}

/// The one-time verifying key at `index`.
pub fn verifying_key(seed: &[u8; 32], index: u32) -> Key {
    secret(seed, index).verifying_key().to_bytes()
}

/// Sign `digest` with key `index`. Same inputs give the same signature.
pub fn sign(seed: &[u8; 32], index: u32, digest: &[u8; 32]) -> Sig {
    let fill = stream(prefix(b"pq-vault/salt", seed, index, digest));
    // A miss on all 4096 salts has negligible probability (DKKW25 Lemma 3).
    secret(seed, index).sign_at(0, digest, fill).expect("salt").into_bytes()
}

/// The vault PDA and bump for `key`.
pub fn vault_address(program: &[u8; 32], key: &Key) -> ([u8; 32], u8) {
    let (addr, bump) = Address::find_program_address(
        &[VAULT_SEED, &key[..LEAF_LEN], &key[LEAF_LEN..]],
        &Address::new_from_array(*program),
    );
    (addr.to_bytes(), bump)
}

/// Data for `open`. Accounts: payer (s,w), vault (w), system program.
pub fn open_data(bump: u8, key: &Key) -> Vec<u8> {
    [&[OPEN, bump][..], key].concat()
}

/// Data for `split`. Accounts: vault (w), recipient (w), refund vault (w).
pub fn split_data(amount: u64, sig: &Sig) -> Vec<u8> {
    [&[SPLIT][..], &amount.to_le_bytes(), sig].concat()
}

/// Data for `close`. Accounts: vault (w), recipient (w).
pub fn close_data(sig: &Sig) -> Vec<u8> {
    [&[CLOSE][..], sig].concat()
}

/// Browser bindings: byte arrays in, byte arrays out.
#[cfg(target_arch = "wasm32")]
mod wasm {
    use wasm_bindgen::prelude::*;

    fn arr<const N: usize>(b: &[u8]) -> Result<[u8; N], JsError> {
        b.try_into().map_err(|_| JsError::new(&format!("expected {N} bytes")))
    }

    /// Returns `key(41) ‖ vault(32) ‖ bump(1)`.
    #[wasm_bindgen]
    pub fn vault_for(seed: &[u8], index: u32, program: &[u8]) -> Result<Vec<u8>, JsError> {
        let key = super::verifying_key(&arr(seed)?, index);
        let (vault, bump) = super::vault_address(&arr(program)?, &key);
        Ok([&key[..], &vault, &[bump]].concat())
    }

    #[wasm_bindgen]
    pub fn open_data(seed: &[u8], index: u32, program: &[u8]) -> Result<Vec<u8>, JsError> {
        let key = super::verifying_key(&arr(seed)?, index);
        let (_, bump) = super::vault_address(&arr(program)?, &key);
        Ok(super::open_data(bump, &key))
    }

    #[wasm_bindgen]
    pub fn split_data(
        seed: &[u8],
        index: u32,
        program: &[u8],
        amount: u64,
        recipient: &[u8],
        refund: &[u8],
    ) -> Result<Vec<u8>, JsError> {
        let (seed, program) = (arr(seed)?, arr(program)?);
        let (vault, _) = super::vault_address(&program, &super::verifying_key(&seed, index));
        let digest = super::split_digest(&program, &vault, amount, &arr(recipient)?, &arr(refund)?);
        Ok(super::split_data(amount, &super::sign(&seed, index, &digest)))
    }

    #[wasm_bindgen]
    pub fn close_data(seed: &[u8], index: u32, program: &[u8], recipient: &[u8]) -> Result<Vec<u8>, JsError> {
        let (seed, program) = (arr(seed)?, arr(program)?);
        let (vault, _) = super::vault_address(&program, &super::verifying_key(&seed, index));
        let digest = super::close_digest(&program, &vault, &arr(recipient)?);
        Ok(super::close_data(&super::sign(&seed, index, &digest)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use solana_winternitz::{Signature, VerifyingKey};

    #[test]
    fn deterministic_and_verifies() {
        let seed = [7u8; 32];
        let digest = [9u8; 32];
        let key = verifying_key(&seed, 0);
        assert_eq!(key, verifying_key(&seed, 0));
        assert_ne!(key, verifying_key(&seed, 1));
        let sig = sign(&seed, 0, &digest);
        assert_eq!(sig, sign(&seed, 0, &digest), "retries must be identical");
        let vk = VerifyingKey::from_bytes(&key);
        assert!(vk.verify(&digest, &Signature::from_bytes(&sig)).is_ok());
        assert!(vk.verify(&[8u8; 32], &Signature::from_bytes(&sig)).is_err());
    }
}

/// Fixed vector shared with web/lib/chain.test.ts: WASM and native must agree.
#[cfg(test)]
mod vector {
    #[test]
    fn known_vault_and_split() {
        let program = solana_address::Address::from_str_const(super::PROGRAM_ID).to_bytes();
        let key = super::verifying_key(&[1; 32], 0);
        let (vault, bump) = super::vault_address(&program, &key);
        let digest = super::split_digest(&program, &vault, 5, &[2; 32], &[3; 32]);
        let data = super::split_data(5, &super::sign(&[1; 32], 0, &digest));
        let line = format!(
            "{} {bump} {}",
            solana_address::Address::new_from_array(vault),
            hex(&data)
        );
        println!("VECTOR {line}");
        assert_eq!(line, include_str!("../../web/lib/vector.txt").trim());
    }

    fn hex(b: &[u8]) -> String {
        b.iter().map(|x| format!("{x:02x}")).collect()
    }
}
