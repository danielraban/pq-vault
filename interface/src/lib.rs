//! pq-vault interface: instruction tags, PDA seeds, error codes and the
//! digests a vault key signs. Shared by the on-chain program and clients so
//! both compute identical bytes.
#![no_std]

use solana_winternitz::PUBLIC_KEY_LEN;

pub const OPEN: u8 = 0;
pub const SPLIT: u8 = 1;
pub const CLOSE: u8 = 2;

pub const VAULT_SEED: &[u8] = b"vault";
/// The leaf half of the key is the first PDA seed after `VAULT_SEED`.
pub const LEAF_LEN: usize = PUBLIC_KEY_LEN - solana_winternitz::PARAMETER_LEN;
/// Domain tag in every digest; bump on any layout change.
pub const DOMAIN: &[u8] = b"pq-vault/v1";

/// Custom error codes.
#[repr(u32)]
pub enum VaultError {
    BadSignature = 0,
    NotVault = 1,
    RefundNotVault = 2,
    InsufficientFunds = 3,
    SameAccount = 4,
}


/// Keccak-256 over the concatenation of `parts`.
#[inline(always)]
fn keccak(parts: &[&[u8]]) -> [u8; 32] {
    #[cfg(target_os = "solana")]
    {
        let mut out = [0u8; 32];
        // SAFETY: the syscall reads `parts.len()` (ptr, len) pairs, the layout
        // of `&[&[u8]]` on SBF, and writes 32 bytes to `out`.
        unsafe {
            solana_define_syscall::definitions::sol_keccak256(
                parts.as_ptr() as *const u8,
                parts.len() as u64,
                out.as_mut_ptr(),
            );
        }
        out
    }
    #[cfg(not(target_os = "solana"))]
    {
        use sha3::Digest;
        let mut h = sha3::Keccak256::new();
        for p in parts {
            h.update(p);
        }
        h.finalize().into()
    }
}

/// Digest a split: `vault` sends `amount` to `recipient`, the rest to `refund`.
pub fn split_digest(
    program: &[u8; 32],
    vault: &[u8; 32],
    amount: u64,
    recipient: &[u8; 32],
    refund: &[u8; 32],
) -> [u8; 32] {
    keccak(&[DOMAIN, program, vault, &[SPLIT], &amount.to_le_bytes(), recipient, refund])
}

/// Digest a close: `vault` sends everything to `recipient`.
pub fn close_digest(program: &[u8; 32], vault: &[u8; 32], recipient: &[u8; 32]) -> [u8; 32] {
    keccak(&[DOMAIN, program, vault, &[CLOSE], recipient])
}

