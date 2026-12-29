//! Demonstration attacks, for education. `demo` forges a drain of a
//! reused-key vault that the deployed program accepts; `brute` brute-forces
//! a truncated hash and extrapolates. Both only prove why the real client
//! never lets a key sign twice.
//!
//! Safety: `demo` uses a throwaway random seed (never the user's wallet seed),
//! refuses any cluster but devnet, forges offline before spending anything,
//! and returns the drained SOL to the fee payer.

use crate::{Ctx, OPEN_CU, Res, SPEND_CU, send};
use pq_vault_attack::{Brute, Forge};
use pq_vault_core::{self as core, VaultState};
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_signer::Signer;
use std::io::{Read, Write};
use std::time::Instant;

const DEMO_SOL: u64 = 10_000_000; // 0.01 SOL, returned to the payer at the end
/// Give up past this many salts. k=3 is ~5e8 (minutes); k=2 is ~3e13 (GPU-hours).
const BUDGET: u64 = 4_000_000_000;
/// Devnet genesis hash; the demo refuses anything else so it cannot spend real SOL.
const DEVNET_GENESIS: &str = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

fn now_base() -> u128 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
}

fn throwaway_seed() -> Res<[u8; 32]> {
    let mut s = [0u8; 32];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut s)?;
    Ok(s)
}

/// Forge a drain of a reused-key vault and submit it. Nothing is spent until
/// the forgery is in hand, and the drained deposit returns to the payer.
pub fn demo(c: &Ctx, reuses: u32) -> Res<()> {
    if reuses < 3 {
        return Err(format!(
            "with {reuses} reuse(s) a forgery needs ~3e13 hashes (GPU-hours), not a live demo. \
             Use 3 (minutes) or 4 (seconds). One signature is unforgeable at any budget."
        )
        .into());
    }
    // Devnet only: this spends rent and fees and submits a forged transaction.
    let genesis = c.rpc.get_genesis_hash()?.to_string();
    if genesis != DEVNET_GENESIS {
        return Err(format!("attack demo runs on devnet only (genesis {genesis}); refusing to spend real SOL").into());
    }

    let program = c.program.as_array();
    // A throwaway victim, unrelated to the user's wallet. Index 0 of a random seed.
    let seed = throwaway_seed()?;
    let key = core::verifying_key(&seed, program, 0);
    let (vault_bytes, bump) = core::vault_address(program, &key);
    let vault_addr = Address::new_from_array(vault_bytes);
    // The attacker drains to the payer, so the deposit comes back.
    let attacker = c.payer.pubkey();
    println!("── reuse-forgery demo (devnet) ──");
    println!("throwaway victim vault: {vault_addr}");

    // 1. Forge offline, before spending anything. The careless victim signs
    //    `reuses` distinct messages with one key; from them we forge a close
    //    the key never signed.
    let mut sigs: Vec<[u8; 849]> = vec![];
    let mut digests: Vec<[u8; 32]> = vec![];
    for _ in 0..reuses {
        let elsewhere = throwaway_seed()?; // a random 32-byte "address"
        let d = core::close_digest(program, vault_addr.as_array(), &elsewhere);
        sigs.push(core::sign(&seed, program, 0, &d));
        digests.push(d);
    }
    let target = core::close_digest(program, vault_addr.as_array(), attacker.as_array());
    let vk = core::verifying_key(&seed, program, 0);
    let mut forge = Forge::new(&vk, &sigs, &digests, target, now_base());
    print!("forging (offline, nothing spent yet)");
    std::io::stdout().flush().ok();
    let t = Instant::now();
    let forged = loop {
        if let Some(s) = forge.step(2_000_000) {
            break s;
        }
        print!(".");
        std::io::stdout().flush().ok();
        if forge.tried() > BUDGET {
            return Err(format!("over budget after {} salts; no SOL spent. Try a higher reuse count.", forge.tried()).into());
        }
    };
    println!(
        "\nforged in {} salts, {:.1}s ({:.2}M salt/s)",
        forge.tried(),
        t.elapsed().as_secs_f64(),
        forge.tried() as f64 / t.elapsed().as_secs_f64() / 1e6
    );

    // 2. Now open and fund the victim vault.
    let open_ix = Instruction {
        program_id: c.program,
        accounts: vec![
            AccountMeta::new(c.payer.pubkey(), true),
            AccountMeta::new(vault_addr, false),
            AccountMeta::new_readonly(solana_system_interface::program::ID, false),
        ],
        data: core::open_data(bump, &key),
    };
    let fund = solana_system_interface::instruction::transfer(&c.payer.pubkey(), &vault_addr, DEMO_SOL);
    send(c, OPEN_CU, &[vault_addr], vec![open_ix, fund])?;
    println!("opened and funded with {:.9} SOL", DEMO_SOL as f64 / 1e9);

    // 3. Submit the forged close. The program verifies against the stored key.
    let ix = Instruction {
        program_id: c.program,
        accounts: vec![AccountMeta::new(vault_addr, false), AccountMeta::new(attacker, false)],
        data: core::close_data(&forged),
    };
    send(c, SPEND_CU, &[vault_addr, attacker], vec![ix])?;

    let after = state_of(c, &vault_addr)?;
    println!("── drained ──");
    println!("the forged close moved the deposit to {attacker} (the payer, so it is recovered)");
    println!("vault state now: {after:?}");
    if after != VaultState::Spent {
        return Err(format!("expected the vault to be spent, got {after:?}").into());
    }
    println!("\nThis worked only because the key signed more than once.");
    println!("The real client makes that impossible: tombstones, a signing ledger, and chain history.");
    Ok(())
}

/// Vault state at a raw address (the demo's throwaway vault is not derived
/// from the user's seed, so `state(c, index)` cannot reach it).
fn state_of(c: &Ctx, addr: &Address) -> Res<VaultState> {
    let acct = c.rpc.get_account(addr).ok();
    Ok(core::vault_state(acct.as_ref().map(|a| (a.owner.as_array(), a.data.as_slice())), c.program.as_array()))
}

/// Brute-force a Keccak-256 truncated to `bits`, then extrapolate from the
/// measured rate to the real 184-bit element and to Grover's square root.
pub fn brute(bits: u32) -> Res<()> {
    if !(8..=32).contains(&bits) {
        return Err("choose 8..=32 bits (32 already takes ~15 min on one core)".into());
    }
    let target = Brute::target_for(format!("pq-vault {}", now_base()).as_bytes());
    println!("── brute-forcing a {bits}-bit truncated Keccak-256 ──");
    let mut brute = Brute::new(bits, target, 0);
    let t = Instant::now();
    let mut next = 1u64;
    let found = loop {
        if let Some(n) = brute.step(2_000_000) {
            break n;
        }
        // Progress, so a wide search does not look hung.
        if brute.tried() / 20_000_000 >= next {
            next += 1;
            print!("\r{} hashes ({:.1}s)…    ", brute.tried(), t.elapsed().as_secs_f64());
            std::io::stdout().flush().ok();
        }
        if brute.tried() > (1u64 << bits).saturating_mul(64) {
            return Err("no preimage found (unexpected)".into());
        }
    };
    let secs = t.elapsed().as_secs_f64();
    let rate = brute.tried() as f64 / secs;
    println!("\rpreimage {found} found in {} tries, {secs:.2}s ({:.2}M hash/s)   ", brute.tried(), rate / 1e6);
    let years = |exp: f64| 2f64.powf(exp) / rate / 3.15e7;
    println!();
    println!("at this rate, on this one core:");
    println!("  invert a 184-bit chain element: 2^184  -> {:.1e} years", years(184.0));
    println!("  Grover's square root (quantum): 2^92   -> {:.1e} years", years(92.0));
    println!("  (the universe is ~1.4e10 years old)");
    Ok(())
}
