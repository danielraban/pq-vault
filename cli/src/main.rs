//! pq-vault CLI.
//!
//!   pq-vault keygen                         new seed in $PQ_VAULT_HOME/seed
//!   pq-vault backup                         print the seed as 24 words
//!   pq-vault restore                        write the seed from words or hex on stdin
//!   pq-vault status                         list open vaults and the next fresh index
//!   pq-vault open <index> <sol>             open fresh vault <index>, or top up an unused open one
//!   pq-vault split <index> <sol> <to>       send <sol> to <to>, rest to a fresh vault
//!   pq-vault close <index> <to>             send everything to <to>
//!
//! Env: PQ_VAULT_RPC (default devnet), PQ_VAULT_PROGRAM, PQ_VAULT_PAYER
//! (Ed25519 fee payer keypair file, default ~/.config/solana/id.json),
//! PQ_VAULT_HOME (default ~/.pq-vault).
//!
//! The seed controls every vault: back it up offline. A key may sign one
//! message ever. Before signing, the CLI checks its ledger and the vault's
//! on-chain history for an earlier spend; only an identical retry is allowed.

mod attack;

use pq_vault_core::{self as core, VaultState};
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
/// Measured on devnet: split ~35.7k CU, close ~35.1k CU, open+deposit 1.5k CU.
pub(crate) const SPEND_CU: u32 = 40_000;
pub(crate) const OPEN_CU: u32 = 6_000;
/// Indices scanned before giving up; far beyond any real wallet.
const MAX_INDEX: u32 = 10_000;
const BATCH: u32 = 100;
const USAGE: &str = "usage:
  pq-vault keygen
  pq-vault backup                 print the seed as 24 words
  pq-vault restore                read 24 words or hex from stdin
  pq-vault status
  pq-vault open <index> <sol>
  pq-vault split <index> <sol> <to>
  pq-vault close <index> <to>
  pq-vault attack demo [reuses]   forge a drain of a deliberately reused-key vault (devnet)
  pq-vault attack brute <bits>    brute-force a truncated hash and extrapolate";

pub(crate) type Res<T> = Result<T, Box<dyn std::error::Error>>;

pub(crate) struct Ctx {
    pub rpc: RpcClient,
    pub program: Address,
    pub payer: Keypair,
    pub home: PathBuf,
    pub seed: [u8; 32],
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let a: Vec<&str> = args.iter().map(String::as_str).collect();
    let result = match a.as_slice() {
        ["keygen"] => keygen(),
        ["backup"] => backup(),
        ["restore"] => restore(),
        ["status"] => ctx().and_then(|c| status(&c)),
        ["open", i, sol] => ctx().and_then(|c| open(&c, i.parse()?, sol_to_lamports(sol)?)),
        ["split", i, sol, to] => {
            ctx().and_then(|c| split(&c, i.parse()?, sol_to_lamports(sol)?, Address::from_str(to)?))
        }
        ["close", i, to] => ctx().and_then(|c| close(&c, i.parse()?, Address::from_str(to)?)),
        ["attack", "demo"] => ctx().and_then(|c| attack::demo(&c, 4)),
        ["attack", "demo", k] => ctx().and_then(|c| attack::demo(&c, k.parse()?)),
        ["attack", "brute", bits] => bits.parse().map_err(Into::into).and_then(attack::brute),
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

pub(crate) fn ctx() -> Res<Ctx> {
    let rpc = env::var("PQ_VAULT_RPC").unwrap_or_else(|_| "https://api.devnet.solana.com".into());
    let program = env::var("PQ_VAULT_PROGRAM").unwrap_or_else(|_| core::PROGRAM_ID.into());
    let payer = env::var("PQ_VAULT_PAYER")
        .unwrap_or_else(|_| format!("{}/.config/solana/id.json", env::var("HOME").unwrap()));
    let home = home();
    Ok(Ctx {
        rpc: RpcClient::new_with_commitment(rpc, CommitmentConfig::confirmed()),
        program: Address::from_str(&program)?,
        payer: read_keypair_file(&payer).map_err(|e| format!("fee payer {payer}: {e}"))?,
        seed: read_seed(&home)?,
        home,
    })
}

fn sol_to_lamports(s: &str) -> Res<u64> {
    let sol: f64 = s.parse()?;
    if !(sol > 0.0 && sol.is_finite()) {
        return Err("amount must be a positive number of SOL".into());
    }
    Ok((sol * LAMPORTS_PER_SOL).round() as u64)
}

fn sol(lamports: u64) -> String {
    format!("{:.9} SOL", lamports as f64 / LAMPORTS_PER_SOL)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn keygen() -> Res<()> {
    let mut seed = [0u8; 32];
    fs::File::open("/dev/urandom")?.read_exact(&mut seed)?;
    write_seed(&seed)
}

/// Print the seed as 24 words. Only the words go to stdout.
fn backup() -> Res<()> {
    let seed = read_seed(&home())?;
    eprintln!("These words control every vault. Write them down offline. They are not a Phantom or Solflare phrase.");
    println!("{}", core::seed_to_words(&seed));
    Ok(())
}

/// Read a backup from stdin, not arguments, so it stays out of shell history.
fn restore() -> Res<()> {
    eprintln!("Enter the 24 words or 64 hex characters on one line:");
    let mut text = String::new();
    std::io::stdin().read_line(&mut text)?;
    write_seed(&core::parse_backup(&text)?)
}

fn write_seed(seed: &[u8; 32]) -> Res<()> {
    let dir = home();
    fs::create_dir_all(&dir)?;
    let path = dir.join("seed");
    // create_new refuses to overwrite an existing seed.
    let mut f = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)
        .map_err(|e| format!("{}: {e}", path.display()))?;
    writeln!(f, "{}", hex(seed))?;
    f.sync_all()?;
    println!("seed written to {} (run `pq-vault backup` and keep the words offline)", path.display());
    Ok(())
}

fn read_seed(home: &std::path::Path) -> Res<[u8; 32]> {
    let path = home.join("seed");
    let text = fs::read_to_string(&path).map_err(|e| format!("{}: {e} (run keygen)", path.display()))?;
    core::parse_backup(&text).map_err(|e| format!("{}: {e}", path.display()).into())
}

pub(crate) fn vault(c: &Ctx, index: u32) -> (Address, u8, core::Key) {
    let key = core::verifying_key(&c.seed, c.program.as_array(), index);
    let (addr, bump) = core::vault_address(c.program.as_array(), &key);
    (Address::new_from_array(addr), bump, key)
}

/// On-chain state and balance of each address, in one RPC call per 100.
fn states(c: &Ctx, addrs: &[Address]) -> Res<Vec<(VaultState, u64)>> {
    let mut out = Vec::with_capacity(addrs.len());
    for chunk in addrs.chunks(BATCH as usize) {
        for acct in c.rpc.get_multiple_accounts(chunk)? {
            out.push(match acct {
                None => (VaultState::Fresh, 0),
                Some(a) => (core::vault_state(Some((a.owner.as_array(), &a.data)), c.program.as_array()), a.lamports),
            });
        }
    }
    Ok(out)
}

pub(crate) fn state(c: &Ctx, index: u32) -> Res<(VaultState, u64)> {
    Ok(states(c, &[vault(c, index).0])?.remove(0))
}

// ---- ledger: what each index committed to sign, per program ----

struct Entry {
    digest: String,
    refund: Option<u32>,
}

fn ledger_path(c: &Ctx) -> PathBuf {
    c.home.join(format!("ledger-{}", c.program))
}

fn ledger_entry(c: &Ctx, index: u32) -> Res<Option<Entry>> {
    for line in fs::read_to_string(ledger_path(c)).unwrap_or_default().lines() {
        let mut parts = line.split(' ');
        if parts.next().map(str::parse::<u32>).transpose()? == Some(index) {
            let digest = parts.next().ok_or("corrupt ledger line")?.to_string();
            let refund = parts.next().filter(|r| *r != "-").map(str::parse).transpose()?;
            return Ok(Some(Entry { digest, refund }));
        }
    }
    Ok(None)
}

fn ledger_add(c: &Ctx, index: u32, digest: &[u8; 32], refund: Option<u32>) -> Res<()> {
    let refund = refund.map_or("-".to_string(), |r| r.to_string());
    let mut f = fs::OpenOptions::new().append(true).create(true).mode(0o600).open(ledger_path(c))?;
    writeln!(f, "{index} {} {refund}", hex(digest))?;
    f.sync_all()?;
    Ok(())
}

const FETCH_THREADS: usize = 4;
const RETRIES: u32 = 6;

/// Run an RPC call, retrying transient failures (rate limits, timeouts)
/// with exponential backoff: 0.5 s, 1 s, 2 s, ...
fn retry<T, E: std::error::Error + 'static>(mut f: impl FnMut() -> Result<T, E>) -> Res<T> {
    let mut wait = std::time::Duration::from_millis(500);
    for attempt in 1.. {
        match f() {
            Ok(v) => return Ok(v),
            Err(_) if attempt < RETRIES => {
                std::thread::sleep(wait);
                wait *= 2;
            }
            Err(e) => return Err(e.into()),
        }
    }
    unreachable!()
}

/// Digests key `index` really signed, rebuilt from its vault's full on-chain
/// history. Only failed transactions are fetched: a successful spend would
/// have left a tombstone, so for an open vault a revealed signature can only
/// sit in a failed one. Dust transfers succeed and cost nothing to skip, so
/// history spam cannot lock a vault. Only spends whose signature verifies
/// count, so forged entries cannot lock it either. Listed at `confirmed`,
/// so failures from seconds ago are seen. Unreadable history is an error,
/// never "nothing signed".
fn signed_on_chain(c: &Ctx, index: u32) -> Res<Vec<[u8; 32]>> {
    use solana_rpc_client::rpc_client::GetConfirmedSignaturesForAddress2Config;
    let (vault, _, key) = vault(c, index);
    let mut sigs = vec![];
    let mut before = None;
    loop {
        let page = retry(|| {
            c.rpc.get_signatures_for_address_with_config(
                &vault,
                GetConfirmedSignaturesForAddress2Config {
                    before,
                    limit: Some(1000),
                    commitment: Some(CommitmentConfig::confirmed()),
                    ..Default::default()
                },
            )
        })?;
        let Some(last) = page.last() else { break };
        before = Some(solana_signature::Signature::from_str(&last.signature)?);
        let full = page.len() == 1000;
        for s in page.iter().filter(|s| s.err.is_some()) {
            sigs.push(solana_signature::Signature::from_str(&s.signature)?);
        }
        if !full {
            break;
        }
    }
    // Fetch in parallel; every fetch must succeed.
    let per = sigs.len().div_ceil(FETCH_THREADS).max(1);
    // Errors cross threads as strings: Box<dyn Error> is not Send.
    let results: Vec<Result<Vec<[u8; 32]>, String>> = std::thread::scope(|scope| {
        let handles: Vec<_> = sigs
            .chunks(per)
            .map(|chunk| {
                scope.spawn(move || {
                    chunk
                        .iter()
                        .map(|sig| verified_in_tx(c, sig, &vault, &key).map_err(|e| format!("{sig}: {e}")))
                        .collect::<Result<Vec<_>, String>>()
                })
            })
            .collect();
        handles.into_iter().map(|h| h.join().unwrap().map(|v| v.concat())).collect()
    });
    let mut digests = vec![];
    for r in results {
        digests.extend(r?);
    }
    Ok(digests)
}

fn verified_in_tx(c: &Ctx, sig: &solana_signature::Signature, vault: &Address, key: &core::Key) -> Res<Vec<[u8; 32]>> {
    use solana_rpc_client_types::config::RpcTransactionConfig;
    use solana_transaction_status_client_types::UiTransactionEncoding;
    let tx = retry(|| {
        c.rpc.get_transaction_with_config(
            sig,
            RpcTransactionConfig {
                encoding: Some(UiTransactionEncoding::Base64),
                commitment: Some(CommitmentConfig::confirmed()),
                max_supported_transaction_version: Some(0),
            },
        )
    })?;
    let tx = tx.transaction.transaction.decode().ok_or("cannot decode transaction")?;
    let keys = tx.message.static_account_keys();
    let mut out = vec![];
    for ix in tx.message.instructions() {
        if keys.get(ix.program_id_index as usize) != Some(&c.program) {
            continue;
        }
        let accounts: Vec<[u8; 32]> = ix.accounts.iter().filter_map(|&i| keys.get(i as usize)).map(|k| k.to_bytes()).collect();
        out.extend(core::signed_digest(c.program.as_array(), vault.as_array(), key, &ix.data, &accounts));
    }
    Ok(out)
}

/// Commit `index` to signing only `digest`. Refuses if the ledger or the
/// chain shows it signed anything else. Persisted before signing.
fn reserve(c: &Ctx, index: u32, digest: &[u8; 32], refund: Option<u32>) -> Res<()> {
    let want = hex(digest);
    if let Some(e) = ledger_entry(c, index)? {
        return if e.digest == want {
            Ok(()) // exact retry: same signature, safe
        } else {
            Err(format!("key {index} already signed a different request; refusing").into())
        };
    }
    if signed_on_chain(c, index)?.iter().any(|d| d != digest) {
        return Err(format!("key {index} signed a different request on-chain; refusing").into());
    }
    ledger_add(c, index, digest, refund)
}

/// A key may hold funds only if it never signed: no ledger entry and no
/// spend in its on-chain history.
fn unsigned(c: &Ctx, index: u32) -> Res<bool> {
    Ok(ledger_entry(c, index)?.is_none() && signed_on_chain(c, index)?.is_empty())
}

/// First index at or after `from` with no account and no ledger entry.
pub(crate) fn first_fresh(c: &Ctx, from: u32) -> Res<u32> {
    let mut start = from;
    while start < MAX_INDEX {
        let addrs: Vec<Address> = (start..start + BATCH).map(|i| vault(c, i).0).collect();
        for (i, (st, _)) in (start..).zip(states(c, &addrs)?) {
            if st == VaultState::Fresh && ledger_entry(c, i)?.is_none() {
                return Ok(i);
            }
        }
        start += BATCH;
    }
    Err(format!("no fresh index below {MAX_INDEX}").into())
}

/// Recipient must end up rent-exempt, or the transaction fails after the
/// signature is already public.
fn check_recipient(c: &Ctx, to: &Address, vaults: &[Address], lamports: u64) -> Res<()> {
    if vaults.contains(to) {
        return Err("recipient cannot be the vault or its refund vault".into());
    }
    let account = c.rpc.get_account(to).ok();
    if account.as_ref().is_some_and(|a| a.executable) {
        return Err(format!("{to} is a program; SOL sent there is lost").into());
    }
    let min = c.rpc.get_minimum_balance_for_rent_exemption(0)?;
    if account.is_none() && lamports < min {
        return Err(format!("{to} is a new account and needs at least {}", sol(min)).into());
    }
    Ok(())
}

fn spendable(c: &Ctx, balance: u64) -> Res<u64> {
    Ok(balance.saturating_sub(c.rpc.get_minimum_balance_for_rent_exemption(41)?))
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

pub(crate) fn send(c: &Ctx, cu: u32, writable: &[Address], ix: Vec<Instruction>) -> Res<()> {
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

fn status(c: &Ctx) -> Res<()> {
    let fresh = first_fresh(c, 0)?;
    let addrs: Vec<Address> = (0..fresh).map(|i| vault(c, i).0).collect();
    for (i, (addr, (st, lamports))) in addrs.iter().zip(states(c, &addrs)?).enumerate() {
        if st == VaultState::Open {
            println!("{i:>5}  {addr}  {}", sol(spendable(c, lamports)?));
        }
    }
    println!("next fresh index: {fresh}");
    Ok(())
}

pub(crate) fn open_ix(c: &Ctx, index: u32) -> Instruction {
    let (addr, bump, key) = vault(c, index);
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
    let (addr, ..) = vault(c, index);
    let mut ixs = vec![];
    match state(c, index)?.0 {
        VaultState::Fresh if ledger_entry(c, index)?.is_none() => ixs.push(open_ix(c, index)),
        // Topping up is safe only while the key has never signed.
        VaultState::Open if unsigned(c, index)? => {}
        _ => {
            let next = first_fresh(c, index + 1)?;
            return Err(format!("key {index} is used and must never hold funds again; use {next}").into());
        }
    }
    ixs.push(solana_system_interface::instruction::transfer(&c.payer.pubkey(), &addr, lamports));
    send(c, OPEN_CU, &[addr], ixs)?;
    println!("vault {index}: {addr}");
    Ok(())
}

fn split(c: &Ctx, index: u32, amount: u64, to: Address) -> Res<()> {
    let (from, ..) = vault(c, index);
    let (st, balance) = state(c, index)?;
    if st != VaultState::Open {
        return Err(format!("vault {index} is not open").into());
    }
    if amount > spendable(c, balance)? {
        return Err(format!("vault {index} holds {}", sol(spendable(c, balance)?)).into());
    }
    // A retry reuses the refund vault this index already committed to.
    let refund_index = match ledger_entry(c, index)?.and_then(|e| e.refund) {
        Some(r) => r,
        None => first_fresh(c, index + 1)?,
    };
    let (refund, ..) = vault(c, refund_index);
    check_recipient(c, &to, &[from, refund], amount)?;
    let digest = core::split_digest(c.program.as_array(), from.as_array(), amount, to.as_array(), refund.as_array());
    reserve(c, index, &digest, Some(refund_index))?;
    // Open the refund vault in its own tx so the spend fits in 1232 bytes.
    if state(c, refund_index)?.0 == VaultState::Fresh {
        send(c, OPEN_CU, &[refund], vec![open_ix(c, refund_index)])?;
    }
    let ix = Instruction {
        program_id: c.program,
        accounts: vec![
            AccountMeta::new(from, false),
            AccountMeta::new(to, false),
            AccountMeta::new(refund, false),
        ],
        data: core::split_data(amount, &core::sign(&c.seed, c.program.as_array(), index, &digest)),
    };
    send(c, SPEND_CU, &[from, to, refund], vec![ix])?;
    println!("remainder in vault {refund_index}: {refund}");
    Ok(())
}

fn close(c: &Ctx, index: u32, to: Address) -> Res<()> {
    let (from, ..) = vault(c, index);
    let (st, balance) = state(c, index)?;
    if st != VaultState::Open {
        return Err(format!("vault {index} is not open").into());
    }
    check_recipient(c, &to, &[from], spendable(c, balance)?)?;
    let digest = core::close_digest(c.program.as_array(), from.as_array(), to.as_array());
    reserve(c, index, &digest, None)?;
    let ix = Instruction {
        program_id: c.program,
        accounts: vec![AccountMeta::new(from, false), AccountMeta::new(to, false)],
        data: core::close_data(&core::sign(&c.seed, c.program.as_array(), index, &digest)),
    };
    send(c, SPEND_CU, &[from, to], vec![ix])
}
