//! Demonstration attacks, for education. `demo` drains a deliberately
//! reused-key vault with a forged signature that the deployed program
//! accepts; `brute` brute-forces a truncated hash and extrapolates. Both
//! only prove why the real client never lets a key sign twice.

use crate::{Ctx, OPEN_CU, Res, SPEND_CU, first_fresh, open_ix, send, state, vault};
use pq_vault_attack::{Brute, Forge};
use pq_vault_core::{self as core, VaultState};
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_signer::Signer;
use std::time::Instant;

const DEMO_SOL: u64 = 10_000_000; // 0.01 SOL into the victim vault
/// Give up past this many salts. k=3 is ~5e8 (minutes); k=2 is ~3e13 (GPU-hours).
const BUDGET: u64 = 4_000_000_000;

fn now_base() -> u128 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
}

/// Open a vault, reveal `reuses` signatures from its one key, forge a close
/// to an attacker address, and submit it. The deployed program accepts.
pub fn demo(c: &Ctx, reuses: u32) -> Res<()> {
    if reuses < 3 {
        return Err(format!(
            "with {reuses} reuse(s) a forgery needs ~3e13 hashes (GPU-hours), not a live demo. \
             Use 3 (minutes) or 4 (seconds). One signature is unforgeable at any budget."
        )
        .into());
    }
    let program = c.program.as_array();
    let index = first_fresh(c, 0)?;
    let (vault_addr, _, _key) = vault(c, index);
    println!("── reuse-forgery demo (devnet) ──");
    println!("victim vault #{index}: {vault_addr}");

    // 1. The victim opens the vault and deposits.
    let mut ixs = vec![open_ix(c, index)];
    ixs.push(solana_system_interface::instruction::transfer(&c.payer.pubkey(), &vault_addr, DEMO_SOL));
    send(c, OPEN_CU, &[vault_addr], ixs)?;
    println!("opened and funded with {:.9} SOL", DEMO_SOL as f64 / 1e9);

    // 2. The careless victim signs `reuses` distinct messages with that one
    //    key (the real client refuses this; here we call the signer directly).
    let mut sigs: Vec<[u8; 849]> = vec![];
    let mut digests: Vec<[u8; 32]> = vec![];
    for _ in 0..reuses {
        let elsewhere = Keypair::new().pubkey();
        let d = core::close_digest(program, vault_addr.as_array(), elsewhere.as_array());
        sigs.push(core::sign(&c.seed, program, index, &d));
        digests.push(d);
    }
    println!("victim revealed {reuses} signatures from one key");

    // 3. Forge a close to the attacker over a message the key never signed.
    let attacker = Keypair::new();
    let target = core::close_digest(program, vault_addr.as_array(), attacker.pubkey().as_array());
    let vk = core::verifying_key(&c.seed, program, index);
    let mut forge = Forge::new(&vk, &sigs, &digests, target, now_base());
    print!("forging");
    use std::io::Write;
    std::io::stdout().flush().ok();
    let t = Instant::now();
    let forged = loop {
        if let Some(s) = forge.step(2_000_000) {
            break s;
        }
        print!(".");
        std::io::stdout().flush().ok();
        if forge.tried() > BUDGET {
            return Err(format!("over budget after {} salts", forge.tried()).into());
        }
    };
    println!(
        "\nforged in {} salts, {:.1}s ({:.2}M salt/s)",
        forge.tried(),
        t.elapsed().as_secs_f64(),
        forge.tried() as f64 / t.elapsed().as_secs_f64() / 1e6
    );

    // 4. Submit the forged close. The program verifies against the stored key.
    let attacker_addr = Address::new_from_array(attacker.pubkey().to_bytes());
    let ix = Instruction {
        program_id: c.program,
        accounts: vec![AccountMeta::new(vault_addr, false), AccountMeta::new(attacker_addr, false)],
        data: core::close_data(&forged),
    };
    send(c, SPEND_CU, &[vault_addr, attacker_addr], vec![ix])?;

    let got = c.rpc.get_balance(&attacker_addr)?;
    println!("── drained ──");
    println!("attacker {attacker_addr}");
    println!("received {:.9} SOL with a forged signature", got as f64 / 1e9);
    let after = state(c, index)?.0;
    println!("vault state now: {after:?}");
    assert_eq!(after, VaultState::Spent);
    println!("\nThis worked only because the key signed more than once.");
    println!("The real client makes that impossible: tombstones, a signing ledger, and chain history.");
    Ok(())
}

/// Brute-force a Keccak-256 truncated to `bits`, then extrapolate from the
/// measured rate to the real 184-bit element and to Grover's square root.
pub fn brute(bits: u32) -> Res<()> {
    if !(8..=40).contains(&bits) {
        return Err("choose 8..=40 bits (40 already takes minutes)".into());
    }
    let target = Brute::target_for(format!("pq-vault {}", now_base()).as_bytes());
    println!("── brute-forcing a {bits}-bit truncated Keccak-256 ──");
    let mut brute = Brute::new(bits, target, 0);
    let t = Instant::now();
    let found = loop {
        if let Some(n) = brute.step(2_000_000) {
            break n;
        }
        if brute.tried() > (1u64 << bits).saturating_mul(64) {
            return Err("no preimage found (unexpected)".into());
        }
    };
    let secs = t.elapsed().as_secs_f64();
    let rate = brute.tried() as f64 / secs;
    println!("preimage {found} found in {} tries, {secs:.2}s ({:.2}M hash/s)", brute.tried(), rate / 1e6);
    let years = |exp: f64| 2f64.powf(exp) / rate / 3.15e7;
    println!();
    println!("at this rate, on this one core:");
    println!("  invert a 184-bit chain element: 2^184  -> {:.1e} years", years(184.0));
    println!("  Grover's square root (quantum): 2^92   -> {:.1e} years", years(92.0));
    println!("  (the universe is ~1.4e10 years old)");
    Ok(())
}
