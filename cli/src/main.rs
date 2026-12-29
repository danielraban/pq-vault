//! pq-vault CLI.
//!
//!   pq-vault keygen                         new seed in $PQ_VAULT_HOME/seed
//!   pq-vault status [count]                 list vaults 0..count (default 10)
//!   pq-vault open <index> <sol>             open vault <index> and deposit
//!   pq-vault split <index> <sol> <to>       send <sol> to <to>, rest to vault index+1
//!   pq-vault close <index> <to>             send everything to <to>
//!
//! Env: PQ_VAULT_RPC (default devnet), PQ_VAULT_PROGRAM, PQ_VAULT_PAYER
//! (Ed25519 fee payer keypair file, default ~/.config/solana/id.json),
//! PQ_VAULT_HOME (default ~/.pq-vault).
//!
//! The seed controls every vault: back it up offline. The ledger records the
//! one digest each index may sign; a different digest for a used index is
//! refused, because two signatures from one key let anyone forge.

use pq_vault_core as core;
use solana_address::Address;
use solana_commitment_config::CommitmentConfig;
use solana_compute_budget_interface::ComputeBudgetInstruction;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::{Keypair, read_keypair_file};
use solana_message::Message;
use solana_rpc_client::rpc_client::RpcClient;
use solana_signer::Signer;
use solana_transaction::Transaction;
use std::io::{Read, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::{env, fs, path::PathBuf, process::exit, str::FromStr};

const LAMPORTS_PER_SOL: f64 = 1e9;
/// Measured: split 35.5k CU, close 35.4k CU, open+deposit 1.5k CU.
const SPEND_CU: u32 = 40_000;
const OPEN_CU: u32 = 6_000;
const USAGE: &str = "usage:
  pq-vault keygen
  pq-vault status [count]
  pq-vault open <index> <sol>
  pq-vault split <index> <sol> <to>
  pq-vault close <index> <to>";

type Res<T> = Result<T, Box<dyn std::error::Error>>;

struct Ctx {
    rpc: RpcClient,
    program: Address,
    payer: Keypair,
    home: PathBuf,
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let a: Vec<&str> = args.iter().map(String::as_str).collect();
    let result = match a.as_slice() {
        ["keygen"] => keygen(),
        ["status"] => ctx().and_then(|c| status(&c, 10)),
        ["status", n] => ctx().and_then(|c| status(&c, n.parse()?)),
        ["open", i, sol] => ctx().and_then(|c| open(&c, i.parse()?, sol_to_lamports(sol)?)),
        ["split", i, sol, to] => {
            ctx().and_then(|c| split(&c, i.parse()?, sol_to_lamports(sol)?, Address::from_str(to)?))
        }
        ["close", i, to] => ctx().and_then(|c| close(&c, i.parse()?, Address::from_str(to)?)),
        _ => {
            eprintln!("{USAGE}");
            exit(2)
        }
    };
    if let Err(e) = result {
        eprintln!("error: {e}");
        exit(1);
    }
}

fn home() -> PathBuf {
    env::var_os("PQ_VAULT_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env::var("HOME").unwrap()).join(".pq-vault"))
}

fn ctx() -> Res<Ctx> {
    let rpc = env::var("PQ_VAULT_RPC").unwrap_or_else(|_| "https://api.devnet.solana.com".into());
    let program = env::var("PQ_VAULT_PROGRAM").unwrap_or_else(|_| core::PROGRAM_ID.into());
    let payer = env::var("PQ_VAULT_PAYER")
        .unwrap_or_else(|_| format!("{}/.config/solana/id.json", env::var("HOME").unwrap()));
    Ok(Ctx {
        rpc: RpcClient::new_with_commitment(rpc, CommitmentConfig::confirmed()),
        program: Address::from_str(&program)?,
        payer: read_keypair_file(&payer).map_err(|e| format!("fee payer {payer}: {e}"))?,
        home: home(),
    })
}

fn sol_to_lamports(s: &str) -> Res<u64> {
    let sol: f64 = s.parse()?;
    if !(sol >= 0.0 && sol.is_finite()) {
        return Err("amount must be a non-negative number of SOL".into());
    }
    Ok((sol * LAMPORTS_PER_SOL).round() as u64)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn keygen() -> Res<()> {
    let dir = home();
    fs::create_dir_all(&dir)?;
    let path = dir.join("seed");
    let mut seed = [0u8; 32];
    fs::File::open("/dev/urandom")?.read_exact(&mut seed)?;
    // create_new refuses to overwrite an existing seed.
    let mut f = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)
        .map_err(|e| format!("{}: {e}", path.display()))?;
    writeln!(f, "{}", hex(&seed))?;
    println!("seed written to {} (back it up offline)", path.display());
    Ok(())
}

fn seed(c: &Ctx) -> Res<[u8; 32]> {
    let path = c.home.join("seed");
    let text = fs::read_to_string(&path).map_err(|e| format!("{}: {e} (run keygen)", path.display()))?;
    let text = text.trim();
    if text.len() != 64 {
        return Err("seed file must hold 64 hex characters".into());
    }
    let mut seed = [0u8; 32];
    for (i, b) in seed.iter_mut().enumerate() {
        *b = u8::from_str_radix(&text[2 * i..2 * i + 2], 16)?;
    }
    Ok(seed)
}

fn vault(c: &Ctx, seed: &[u8; 32], index: u32) -> (Address, u8, core::Key) {
    let key = core::verifying_key(seed, index);
    let (addr, bump) = core::vault_address(c.program.as_array(), &key);
    (Address::new_from_array(addr), bump, key)
}

fn is_open(c: &Ctx, addr: &Address) -> bool {
    c.rpc.get_account(addr).map(|a| a.owner == c.program).unwrap_or(false)
}

/// A key is fresh if it never signed (ledger) and its vault address has no
/// history on-chain. Closed and never-opened vaults look alike as accounts,
/// so history is what tells them apart, also after restoring the seed on a
/// new machine. An RPC error counts as used, the safe side.
fn fresh(c: &Ctx, seed: &[u8; 32], index: u32) -> Res<bool> {
    if signed_digest(c, index)?.is_some() {
        return Ok(false);
    }
    let (addr, ..) = vault(c, seed, index);
    Ok(c.rpc.get_signatures_for_address(&addr).map(|s| s.is_empty()).unwrap_or(false))
}

/// The refund vault for a split of `index`: the next index that is fresh or
/// is open with no signature yet (opened by an earlier, interrupted split).
fn next_fresh_or_opened(c: &Ctx, seed: &[u8; 32], mut index: u32) -> Res<u32> {
    loop {
        index += 1;
        let (addr, ..) = vault(c, seed, index);
        if signed_digest(c, index)?.is_none() && (is_open(c, &addr) || fresh(c, seed, index)?) {
            return Ok(index);
        }
    }
}

/// First fresh index at or after `index`.
fn first_fresh(c: &Ctx, seed: &[u8; 32], mut index: u32) -> Res<u32> {
    while !fresh(c, seed, index)? {
        index += 1;
    }
    Ok(index)
}

/// The digest `index` signed, if any.
fn signed_digest(c: &Ctx, index: u32) -> Res<Option<String>> {
    for line in fs::read_to_string(c.home.join("ledger")).unwrap_or_default().lines() {
        if let Some((i, d)) = line.split_once(' ')
            && i.parse::<u32>()? == index
        {
            return Ok(Some(d.to_string()));
        }
    }
    Ok(None)
}

/// Allow `index` to sign only `digest`, ever. Persisted before signing.
fn reserve(c: &Ctx, index: u32, digest: &[u8; 32]) -> Res<()> {
    let want = hex(digest);
    match signed_digest(c, index)? {
        Some(d) if d == want => return Ok(()), // exact retry: same signature, safe
        Some(_) => return Err(format!("key {index} already signed a different message; refusing").into()),
        None => {}
    }
    let path = c.home.join("ledger");
    let mut f = fs::OpenOptions::new().append(true).create(true).mode(0o600).open(&path)?;
    writeln!(f, "{index} {want}")?;
    f.sync_all()?;
    Ok(())
}

/// Median recent priority fee for these accounts, in micro-lamports per CU.
fn priority_fee(c: &Ctx, accounts: &[Address]) -> u64 {
    let mut fees: Vec<u64> = c
        .rpc
        .get_recent_prioritization_fees(accounts)
        .map(|f| f.into_iter().map(|f| f.prioritization_fee).collect())
        .unwrap_or_default();
    fees.sort_unstable();
    fees.get(fees.len() / 2).copied().unwrap_or(0)
}

fn send(c: &Ctx, cu: u32, writable: &[Address], ix: Vec<Instruction>) -> Res<()> {
    let mut ixs = vec![
        ComputeBudgetInstruction::set_compute_unit_limit(cu),
        ComputeBudgetInstruction::set_compute_unit_price(priority_fee(c, writable)),
    ];
    ixs.extend(ix);
    let hash = c.rpc.get_latest_blockhash()?;
    let msg = Message::new_with_blockhash(&ixs, Some(&c.payer.pubkey()), &hash);
    let tx = Transaction::new(&[&c.payer], msg, hash);
    let sig = c.rpc.send_and_confirm_transaction(&tx)?;
    println!("tx {sig}");
    Ok(())
}

fn status(c: &Ctx, count: u32) -> Res<()> {
    let seed = seed(c)?;
    let addrs: Vec<Address> = (0..count).map(|i| vault(c, &seed, i).0).collect();
    let accounts = c.rpc.get_multiple_accounts(&addrs)?;
    for (i, (addr, acct)) in addrs.iter().zip(accounts).enumerate() {
        let state = match acct {
            Some(a) if a.owner == c.program => format!("{:.9} SOL", a.lamports as f64 / LAMPORTS_PER_SOL),
            _ => "-".into(),
        };
        println!("{i:>4}  {addr}  {state}");
    }
    println!("first fresh index: {}", first_fresh(c, &seed, 0)?);
    Ok(())
}

fn open_ix(c: &Ctx, seed: &[u8; 32], index: u32) -> Instruction {
    let (addr, bump, key) = vault(c, seed, index);
    Instruction {
        program_id: c.program,
        accounts: vec![
            AccountMeta::new(c.payer.pubkey(), true),
            AccountMeta::new(addr, false),
            AccountMeta::new_readonly(solana_system_interface::program::ID, false),
        ],
        data: core::open_data(bump, &key),
    }
}

fn open(c: &Ctx, index: u32, lamports: u64) -> Res<()> {
    let seed = seed(c)?;
    let (addr, ..) = vault(c, &seed, index);
    let mut ixs = vec![];
    if !is_open(c, &addr) {
        if !fresh(c, &seed, index)? {
            let next = first_fresh(c, &seed, index + 1)?;
            return Err(format!("key {index} was used before and must never hold funds again; use {next}").into());
        }
        ixs.push(open_ix(c, &seed, index));
    }
    if lamports > 0 {
        ixs.push(solana_system_interface::instruction::transfer(&c.payer.pubkey(), &addr, lamports));
    }
    send(c, OPEN_CU, &[addr], ixs)?;
    println!("vault {index}: {addr}");
    Ok(())
}

fn split(c: &Ctx, index: u32, amount: u64, to: Address) -> Res<()> {
    let seed = seed(c)?;
    let (from, ..) = vault(c, &seed, index);
    if !is_open(c, &from) {
        return Err(format!("vault {index} is not open").into());
    }
    // The remainder goes to a fresh vault. Open it in its own tx first so the
    // spend tx stays under the 1232-byte limit. A retry after a failed spend
    // reuses the refund vault the ledger committed to.
    let refund_index = next_fresh_or_opened(c, &seed, index)?;
    let (refund, ..) = vault(c, &seed, refund_index);
    if !is_open(c, &refund) {
        send(c, OPEN_CU, &[refund], vec![open_ix(c, &seed, refund_index)])?;
    }
    let digest = core::split_digest(c.program.as_array(), from.as_array(), amount, to.as_array(), refund.as_array());
    reserve(c, index, &digest)?;
    let ix = Instruction {
        program_id: c.program,
        accounts: vec![
            AccountMeta::new(from, false),
            AccountMeta::new(to, false),
            AccountMeta::new(refund, false),
        ],
        data: core::split_data(amount, &core::sign(&seed, index, &digest)),
    };
    send(c, SPEND_CU, &[from, to, refund], vec![ix])?;
    println!("remainder in vault {refund_index}: {refund}");
    Ok(())
}

fn close(c: &Ctx, index: u32, to: Address) -> Res<()> {
    let seed = seed(c)?;
    let (from, ..) = vault(c, &seed, index);
    if !is_open(c, &from) {
        return Err(format!("vault {index} is not open").into());
    }
    let digest = core::close_digest(c.program.as_array(), from.as_array(), to.as_array());
    reserve(c, index, &digest)?;
    let ix = Instruction {
        program_id: c.program,
        accounts: vec![AccountMeta::new(from, false), AccountMeta::new(to, false)],
        data: core::close_data(&core::sign(&seed, index, &digest)),
    };
    send(c, SPEND_CU, &[from, to], vec![ix])
}
