//! pq-vault: a SOL vault that only moves funds on a valid Winternitz
//! one-time signature (`solana-winternitz` 0.3, DKKW25 target-sum WOTS over
//! Keccak-256).
//!
//! Vault account: a PDA with seeds `["vault", leaf(23), parameter(18)]`, owned
//! by this program. Its 41 data bytes are the one-time verifying key.
//!
//! | Tag | Data after tag                 | Accounts                                   |
//! |-----|--------------------------------|--------------------------------------------|
//! | 0   | bump(1) ‖ key(41)              | payer (s,w), vault (w), system program     |
//! | 1   | amount u64 LE(8) ‖ sig(849)    | vault (w), recipient (w), refund vault (w) |
//! | 2   | sig(849)                       | vault (w), recipient (w)                   |
//!
//! The signed digest is computed on-chain from the accounts and amount, so a
//! signature cannot be moved to another vault, amount or recipient.
#![cfg_attr(target_os = "solana", no_std)]

use pinocchio::{AccountView, Address, ProgramResult, error::ProgramError};
use solana_winternitz::{PUBLIC_KEY_LEN, SIGNATURE_LEN, Signature, VerifyingKey};
use pq_vault_interface::*;

#[inline(always)]
fn err(e: VaultError) -> ProgramError {
    ProgramError::Custom(e as u32)
}

mod entry {
    pinocchio::program_entrypoint!(crate::process);
    pinocchio::no_allocator!();
    pinocchio::nostd_panic_handler!();
}

fn process(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    match data.split_first() {
        Some((&SPLIT, rest)) => split(program_id, accounts, rest),
        Some((&CLOSE, rest)) => close(program_id, accounts, rest),
        Some((&OPEN, rest)) => open(program_id, accounts, rest),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

fn open(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [payer, vault, _system, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if data.len() != 1 + PUBLIC_KEY_LEN {
        return Err(ProgramError::InvalidInstructionData);
    }
    let (bump, key) = (&data[..1], &data[1..]);
    // invoke_signed makes the runtime check that `vault` is the PDA of these
    // seeds, so the program does not derive it. Prefunded addresses still open,
    // so a 1-lamport transfer cannot block a vault.
    use pinocchio::cpi::{Seed, Signer};
    let seeds = [
        Seed::from(VAULT_SEED),
        Seed::from(&key[..LEAF_LEN]),
        Seed::from(&key[LEAF_LEN..]),
        Seed::from(bump),
    ];
    pinocchio_system::instructions::CreateAccountAllowPrefund::with_minimum_balance(
        payer,
        vault,
        PUBLIC_KEY_LEN as u64,
        program_id,
        None,
    )?
    .invoke_signed(&[Signer::from(&seeds)])?;
    vault.try_borrow_mut()?.copy_from_slice(key);
    Ok(())
}

/// Verify `sig` over `digest` with the key stored in `vault`. The caller has
/// checked `is_vault(vault)`.
#[inline(always)]
fn verify(vault: &AccountView, digest: &[u8; 32], sig: &[u8]) -> ProgramResult {
    // SAFETY: no mutable borrow of vault data is live at this point.
    let key = VerifyingKey::ref_from_bytes(unsafe { vault.borrow_unchecked() })
        .map_err(|_| err(VaultError::NotVault))?;
    let sig = Signature::ref_from_bytes(sig).map_err(|_| ProgramError::InvalidInstructionData)?;
    key.verify(digest, sig).map_err(|_| err(VaultError::BadSignature))
}

/// An open vault: ours, 41 bytes, key not zeroed. A spent vault keeps its
/// account as a tombstone (zeroed key, rent-exempt), so its address can never
/// be opened again and old signatures can never verify against it.
#[inline(always)]
fn is_vault(program_id: &Address, account: &AccountView) -> bool {
    account.owned_by(program_id)
        && account.data_len() == PUBLIC_KEY_LEN
        // SAFETY: no mutable borrow of this account's data is live.
        && unsafe { account.borrow_unchecked() }.iter().any(|&b| b != 0)
}

/// Balance above the tombstone's rent: what a spend may move.
#[inline(always)]
fn spendable(vault: &AccountView) -> Result<(u64, u64), ProgramError> {
    use pinocchio::sysvars::{Sysvar, rent::Rent};
    let keep = Rent::get()?.try_minimum_balance(PUBLIC_KEY_LEN)?;
    Ok((vault.lamports().saturating_sub(keep), keep))
}

/// Leave `vault` as a tombstone holding exactly its rent.
#[inline(always)]
fn tombstone(vault: &mut AccountView, keep: u64) -> ProgramResult {
    vault.set_lamports(keep);
    vault.try_borrow_mut()?.fill(0);
    Ok(())
}

fn split(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [vault, recipient, refund, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if data.len() != 8 + SIGNATURE_LEN {
        return Err(ProgramError::InvalidInstructionData);
    }
    if !is_vault(program_id, vault) {
        return Err(err(VaultError::NotVault));
    }
    if vault.address() == recipient.address() || vault.address() == refund.address() {
        return Err(err(VaultError::SameAccount));
    }
    // The remainder must land in another vault, never in a plain address
    // where no instruction could move it again.
    if !is_vault(program_id, refund) {
        return Err(err(VaultError::RefundNotVault));
    }
    let amount = u64::from_le_bytes(data[..8].try_into().unwrap());
    let (total, keep) = spendable(vault)?;
    if amount > total {
        return Err(err(VaultError::InsufficientFunds));
    }
    let digest = split_digest(
        program_id.as_array(),
        vault.address().as_array(),
        amount,
        recipient.address().as_array(),
        refund.address().as_array(),
    );
    verify(vault, &digest, &data[8..])?;

    // Lamports move by direct writes: the program owns the vault, so no CPI.
    // Read each balance just before writing it in case recipient == refund.
    recipient.set_lamports(recipient.lamports() + amount);
    refund.set_lamports(refund.lamports() + (total - amount));
    tombstone(vault, keep)
}

fn close(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    let [vault, recipient, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if data.len() != SIGNATURE_LEN {
        return Err(ProgramError::InvalidInstructionData);
    }
    if !is_vault(program_id, vault) {
        return Err(err(VaultError::NotVault));
    }
    if vault.address() == recipient.address() {
        return Err(err(VaultError::SameAccount));
    }
    let digest = close_digest(
        program_id.as_array(),
        vault.address().as_array(),
        recipient.address().as_array(),
    );
    verify(vault, &digest, data)?;

    let (total, keep) = spendable(vault)?;
    recipient.set_lamports(recipient.lamports() + total);
    tombstone(vault, keep)
}
