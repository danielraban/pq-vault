//! Client side of pq-vault: deterministic one-time keys from one seed,
//! vault addresses, signing and instruction data. Compiles natively (CLI,
//! tests) and to WASM (web app), so every client hashes the same way.
//!
//! Key `i` for program `p` comes from `seed`: its chain starts and parameter
//! are a Keccak-256 counter stream over `"pq-vault/key/v2" ‖ p ‖ seed ‖ i`.
//! The program ID keeps keys on devnet, mainnet and any redeploy disjoint,
//! so a key spent on one can never count as fresh on another. Signing salts
//! come from `"pq-vault/salt/v2" ‖ p ‖ seed ‖ i ‖ digest`, so signing the same digest twice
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

fn prefix(tag: &[u8], program: &[u8; 32], seed: &[u8; 32], index: u32, extra: &[u8]) -> Vec<u8> {
    [tag, program, seed, &index.to_le_bytes(), extra].concat()
}

fn secret(seed: &[u8; 32], program: &[u8; 32], index: u32) -> SecretKey {
    // The stream never fails, so generation cannot fail.
    SecretKey::generate(stream(prefix(b"pq-vault/key/v2", program, seed, index, &[]))).expect("keccak stream")
}

/// The one-time verifying key at `index` for `program`.
pub fn verifying_key(seed: &[u8; 32], program: &[u8; 32], index: u32) -> Key {
    secret(seed, program, index).verifying_key().to_bytes()
}

/// Sign `digest` with key `index`. Same inputs give the same signature.
pub fn sign(seed: &[u8; 32], program: &[u8; 32], index: u32, digest: &[u8; 32]) -> Sig {
    let fill = stream(prefix(b"pq-vault/salt/v2", program, seed, index, digest));
    // A miss on all 4096 salts has negligible probability (DKKW25 Lemma 3).
    secret(seed, program, index).sign_at(0, digest, fill).expect("salt").into_bytes()
}

/// The seed as 24 BIP39 English words. The words encode the seed itself (the
/// BIP39 entropy, not the PBKDF2 output that wallets derive keys from), so
/// they convert back to the same 32 bytes.
pub fn seed_to_words(seed: &[u8; 32]) -> String {
    let m = bip39::Mnemonic::from_entropy(seed).expect("32 bytes is valid entropy");
    m.words().collect::<Vec<_>>().join(" ")
}

/// Read a seed backup: 24 BIP39 words with a valid checksum, or 64 hex
/// characters. Case and spacing do not matter.
pub fn parse_backup(text: &str) -> Result<[u8; 32], &'static str> {
    let text = text.trim().to_ascii_lowercase();
    if text.len() == 64 && text.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Ok(core::array::from_fn(|i| u8::from_str_radix(&text[2 * i..2 * i + 2], 16).unwrap()));
    }
    let words: Vec<&str> = text.split_whitespace().collect();
    if words.len() != 24 {
        return Err("backup must be 24 words or 64 hex characters");
    }
    let m = bip39::Mnemonic::parse_in_normalized(bip39::Language::English, &words.join(" ")).map_err(|e| match e {
        bip39::Error::UnknownWord(_) => "backup has a word that is not in the BIP39 English list",
        _ => "backup words do not match their checksum; check spelling and order",
    })?;
    let (entropy, _) = m.to_entropy_array();
    Ok(entropy[..32].try_into().unwrap())
}

/// For a past top-level instruction to the vault program, the digest the
/// key of `vault` really signed, or `None`. `None` unless the instruction is
/// a well-formed split or close of `vault` whose signature verifies against
/// `key`. Clients use this to rebuild, from chain history, what a key
/// already signed, so a lost ledger cannot lead to a second signature.
/// Verifying matters: anyone can put a failed transaction with a garbage
/// signature into a vault's history, and that must not lock the vault.
pub fn signed_digest(program: &[u8; 32], vault: &[u8; 32], key: &Key, data: &[u8], accounts: &[[u8; 32]]) -> Option<[u8; 32]> {
    let (digest, sig) = match (data.split_first()?, accounts) {
        ((&SPLIT, rest), [v, recipient, refund, ..]) if v == vault && rest.len() == 8 + SIGNATURE_LEN => {
            let amount = u64::from_le_bytes(rest[..8].try_into().ok()?);
            (split_digest(program, vault, amount, recipient, refund), &rest[8..])
        }
        ((&CLOSE, rest), [v, recipient, ..]) if v == vault && rest.len() == SIGNATURE_LEN => {
            (close_digest(program, vault, recipient), rest)
        }
        _ => return None,
    };
    let key = solana_winternitz::VerifyingKey::from_bytes(key);
    key.verify(&digest, solana_winternitz::Signature::ref_from_bytes(sig).ok()?).ok()?;
    Some(digest)
}

/// State of a vault account as fetched from RPC.
#[derive(Debug, PartialEq, Eq)]
pub enum VaultState {
    /// Never opened, so the key is fresh.
    Fresh,
    /// Open, holding this key.
    Open,
    /// Spent: a tombstone with a zeroed key. Never reuse this index.
    Spent,
    /// Some other account at the address (should not happen): treat as used.
    Foreign,
}

/// Classify the account at a vault address from its owner and data.
pub fn vault_state(account: Option<(&[u8; 32], &[u8])>, program: &[u8; 32]) -> VaultState {
    match account {
        None => VaultState::Fresh,
        // Someone sent SOL to the address before it opened: a plain account of
        // the system program (address zero). `open` still works on it.
        Some((owner, [])) if *owner == [0; 32] => VaultState::Fresh,
        Some((owner, data)) if owner == program && data.len() == PUBLIC_KEY_LEN => {
            if data.iter().all(|&b| b == 0) { VaultState::Spent } else { VaultState::Open }
        }
        Some(_) => VaultState::Foreign,
    }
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

    #[wasm_bindgen]
    pub fn seed_to_words(seed: &[u8]) -> Result<String, JsError> {
        Ok(super::seed_to_words(&arr(seed)?))
    }

    #[wasm_bindgen]
    pub fn parse_backup(text: &str) -> Result<Vec<u8>, JsError> {
        super::parse_backup(text).map(|s| s.to_vec()).map_err(JsError::new)
    }

    /// Returns `key(41) ‖ vault(32) ‖ bump(1)`.
    #[wasm_bindgen]
    pub fn vault_for(seed: &[u8], index: u32, program: &[u8]) -> Result<Vec<u8>, JsError> {
        let program = arr(program)?;
        let key = super::verifying_key(&arr(seed)?, &program, index);
        let (vault, bump) = super::vault_address(&program, &key);
        Ok([&key[..], &vault, &[bump]].concat())
    }

    #[wasm_bindgen]
    pub fn open_data(seed: &[u8], index: u32, program: &[u8]) -> Result<Vec<u8>, JsError> {
        let program = arr(program)?;
        let key = super::verifying_key(&arr(seed)?, &program, index);
        let (_, bump) = super::vault_address(&program, &key);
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
        let (vault, _) = super::vault_address(&program, &super::verifying_key(&seed, &program, index));
        let digest = super::split_digest(&program, &vault, amount, &arr(recipient)?, &arr(refund)?);
        Ok(super::split_data(amount, &super::sign(&seed, &program, index, &digest)))
    }

    /// Digest of a split/close request, to compare with chain history.
    #[wasm_bindgen]
    pub fn request_digest(program: &[u8], vault: &[u8], close: bool, amount: u64, recipient: &[u8], refund: &[u8]) -> Result<Vec<u8>, JsError> {
        let (program, vault, recipient) = (arr(program)?, arr(vault)?, arr(recipient)?);
        Ok(if close {
            super::close_digest(&program, &vault, &recipient)
        } else {
            super::split_digest(&program, &vault, amount, &recipient, &arr(refund)?)
        }
        .to_vec())
    }

    /// The digest key `index` really signed in a past instruction (32
    /// bytes), or empty if it is not a verified spend of that vault.
    /// `accounts` is the instruction's account keys, 32 bytes each.
    #[wasm_bindgen]
    pub fn signed_digest(seed: &[u8], index: u32, program: &[u8], data: &[u8], accounts: &[u8]) -> Result<Vec<u8>, JsError> {
        let program = arr(program)?;
        let key = super::verifying_key(&arr(seed)?, &program, index);
        let (vault, _) = super::vault_address(&program, &key);
        let keys: Vec<[u8; 32]> = accounts.chunks_exact(32).map(|c| c.try_into().unwrap()).collect();
        Ok(super::signed_digest(&program, &vault, &key, data, &keys).map(|d| d.to_vec()).unwrap_or_default())
    }

    #[wasm_bindgen]
    pub fn close_data(seed: &[u8], index: u32, program: &[u8], recipient: &[u8]) -> Result<Vec<u8>, JsError> {
        let (seed, program) = (arr(seed)?, arr(program)?);
        let (vault, _) = super::vault_address(&program, &super::verifying_key(&seed, &program, index));
        let digest = super::close_digest(&program, &vault, &arr(recipient)?);
        Ok(super::close_data(&super::sign(&seed, &program, index, &digest)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use solana_winternitz::{Signature, VerifyingKey};

    #[test]
    fn signed_digest_counts_only_verified_spends() {
        let (seed, p, r, f) = ([7u8; 32], [1u8; 32], [3u8; 32], [4u8; 32]);
        let key = verifying_key(&seed, &p, 0);
        let (v, _) = vault_address(&p, &key);
        let split = split_digest(&p, &v, 7, &r, &f);
        let close = close_digest(&p, &v, &r);
        let real_split = split_data(7, &sign(&seed, &p, 0, &split));
        let real_close = close_data(&sign(&seed, &p, 0, &close));
        assert_eq!(signed_digest(&p, &v, &key, &real_split, &[v, r, f]), Some(split));
        assert_eq!(signed_digest(&p, &v, &key, &real_close, &[v, r]), Some(close));
        // A forged entry (garbage signature) must not count.
        assert_eq!(signed_digest(&p, &v, &key, &close_data(&[0; SIGNATURE_LEN]), &[v, r]), None);
        // A real signature replayed with a changed recipient does not verify.
        assert_eq!(signed_digest(&p, &v, &key, &real_close, &[v, f]), None);
        // Another vault's instruction, or an open, does not count.
        assert_eq!(signed_digest(&p, &v, &key, &real_close, &[f, r]), None);
        assert_eq!(signed_digest(&p, &v, &key, &open_data(1, &key), &[v, r, f]), None);
    }

    #[test]
    fn prefunded_address_is_still_fresh() {
        let p = [5; 32];
        assert_eq!(vault_state(None, &p), VaultState::Fresh);
        assert_eq!(vault_state(Some((&[0; 32], &[])), &p), VaultState::Fresh);
        assert_eq!(vault_state(Some((&p, &[1; PUBLIC_KEY_LEN])), &p), VaultState::Open);
        assert_eq!(vault_state(Some((&p, &[0; PUBLIC_KEY_LEN])), &p), VaultState::Spent);
        assert_eq!(vault_state(Some((&[6; 32], &[])), &p), VaultState::Foreign);
    }

    #[test]
    fn backup_words_round_trip() {
        // Official BIP39 vector for 32 zero bytes.
        let zero = format!("{}art", "abandon ".repeat(23));
        assert_eq!(seed_to_words(&[0; 32]), zero);
        let seed: [u8; 32] = core::array::from_fn(|i| (i * 37 + 200) as u8);
        let words = seed_to_words(&seed);
        assert_eq!(parse_backup(&words), Ok(seed));
        assert_eq!(parse_backup(&format!("\n {} ", words.to_uppercase().replace(' ', "\n  "))), Ok(seed));
        let hex: String = seed.iter().map(|b| format!("{b:02X}")).collect();
        assert_eq!(parse_backup(&hex), Ok(seed));
        // Bad checksum, unknown word, valid 12-word phrase, short hex.
        assert!(parse_backup(&"abandon ".repeat(24)).is_err());
        assert!(parse_backup(&zero.replace("art", "zzzz")).is_err());
        assert!(parse_backup(&format!("{}about", "abandon ".repeat(11))).is_err());
        assert!(parse_backup(&hex[..62]).is_err());
    }

    #[test]
    fn deterministic_and_verifies() {
        let seed = [7u8; 32];
        let (p, q) = ([5u8; 32], [6u8; 32]);
        let digest = [9u8; 32];
        let key = verifying_key(&seed, &p, 0);
        assert_eq!(key, verifying_key(&seed, &p, 0));
        assert_ne!(key, verifying_key(&seed, &p, 1));
        assert_ne!(key, verifying_key(&seed, &q, 0), "keys must differ per program");
        let sig = sign(&seed, &p, 0, &digest);
        assert_eq!(sig, sign(&seed, &p, 0, &digest), "retries must be identical");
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
        let key = super::verifying_key(&[1; 32], &program, 0);
        let (vault, bump) = super::vault_address(&program, &key);
        let digest = super::split_digest(&program, &vault, 5, &[2; 32], &[3; 32]);
        let data = super::split_data(5, &super::sign(&[1; 32], &program, 0, &digest));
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
