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
use solana_transaction_status_client_types::{
    EncodedTransactionWithStatusMeta, UiInstruction, UiTransactionEncoding, option_serializer::OptionSerializer,
};
use std::io::{ErrorKind, Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::exit,
    str::FromStr,
};

const LAMPORTS_PER_SOL: f64 = 1e9;
/// Measured on devnet: split ~35.7k CU, close ~35.1k CU, open+deposit 1.5k CU.
pub(crate) const SPEND_CU: u32 = 40_000;
pub(crate) const OPEN_CU: u32 = 6_000;
/// Indices scanned before giving up; far beyond any real wallet.
const MAX_INDEX: u32 = 10_000;
const BATCH: u32 = 100;
/// Stop listing after this many unused indices at the end of a batch.
const GAP: usize = 20;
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

/// Every ledger entry, in order. Only a missing file means "nothing signed":
/// an unreadable or damaged ledger is an error, so the caller will not sign.
fn read_ledger(path: &Path) -> Res<Vec<(u32, Entry)>> {
    let text = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(format!("ledger {}: {e}; refusing to continue", path.display()).into()),
    };
    // A line cut short by a crash can still parse, with the wrong refund index.
    if !text.is_empty() && !text.ends_with('\n') {
        return Err(format!(
            "the last line of {} is incomplete; if a crash cut it off, its key signed nothing and you can delete that line",
            path.display()
        )
        .into());
    }
    text.lines()
        .map(|line| {
            let bad = || format!("corrupt ledger line in {}: {line:?}", path.display());
            let (index, digest, refund) = match line.split(' ').collect::<Vec<_>>()[..] {
                [index, digest, refund] => (index, digest, refund),
                [index, digest] => (index, digest, "-"), // written before refunds were recorded
                _ => return Err(bad().into()),
            };
            if digest.len() != 64 {
                return Err(bad().into());
            }
            let refund = if refund == "-" { None } else { Some(refund.parse().map_err(|_| bad())?) };
            Ok((index.parse().map_err(|_| bad())?, Entry { digest: digest.into(), refund }))
        })
        .collect()
}

/// Commands that change state hold this lock from their first check until they
/// end. Two at once could pick the same fresh index, or commit a key to a
/// refund vault that the other is spending.
fn lock_ledger(path: &Path) -> Res<fs::File> {
    let file = fs::OpenOptions::new().append(true).create(true).mode(0o600).open(path)?;
    file.lock()?;
    check_same_file(&file, path)?;
    Ok(file)
}

/// An editor or a restore can replace the ledger while a command waits or
/// runs. An entry written to the old file would be lost.
fn check_same_file(file: &fs::File, path: &Path) -> Res<()> {
    let id = |m: fs::Metadata| (m.dev(), m.ino());
    if fs::metadata(path).ok().map(id) != Some(id(file.metadata()?)) {
        return Err(format!("{} was replaced while this command ran; nothing was signed, run it again", path.display()).into());
    }
    Ok(())
}

fn ledger_entry(c: &Ctx, index: u32) -> Res<Option<Entry>> {
    Ok(read_ledger(&ledger_path(c))?.into_iter().find(|(i, _)| *i == index).map(|(_, e)| e))
}

/// Refund indices claimed by splits that have not landed, with the index of
/// the vault that sends. Nothing else may open or spend them: once such a
/// refund vault is spent, the split can never succeed and its funds are stuck.
fn reserved(c: &Ctx) -> Res<Vec<(u32, u32)>> {
    let claims: Vec<(u32, u32)> =
        read_ledger(&ledger_path(c))?.into_iter().filter_map(|(from, e)| Some((e.refund?, from))).collect();
    let senders: Vec<Address> = claims.iter().map(|&(_, from)| vault(c, from).0).collect();
    let open = states(c, &senders)?;
    Ok(claims.into_iter().zip(open).filter(|(_, (st, _))| *st == VaultState::Open).map(|(claim, _)| claim).collect())
}

fn check_not_reserved(c: &Ctx, index: u32) -> Res<()> {
    match reserved(c)?.iter().find(|&&(refund, from)| refund == index && from != index) {
        Some((_, from)) => {
            Err(format!("vault {index} is the refund vault of the pending split from vault {from}; repeat that split first").into())
        }
        None => Ok(()),
    }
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

/// A request a key really signed, found in chain history.
struct Signed {
    digest: [u8; 32],
    /// Where a split sends its remainder.
    refund: Option<Address>,
    /// For messages.
    what: String,
}

/// Requests key `index` really signed, rebuilt from its vault's full on-chain
/// history. Only failed transactions are fetched: a successful spend would
/// have left a tombstone, so for an open vault a revealed signature can only
/// sit in a failed one. Dust transfers succeed and cost nothing to skip, so
/// history spam cannot lock a vault. Only spends whose signature verifies
/// count, so forged entries cannot lock it either. Listed at `confirmed`,
/// so failures from seconds ago are seen. Unreadable history is an error,
/// never "nothing signed".
///
/// Failed transactions found to hold no spend are remembered in a file, so an
/// interrupted check resumes and history spam only delays a spend. Losing that
/// file costs time, not safety.
fn signed_on_chain(c: &Ctx, index: u32) -> Res<Vec<Signed>> {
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
    let path = c.home.join(format!("checked-{}", c.program));
    let checked = fs::read_to_string(&path).unwrap_or_default();
    let checked: std::collections::HashSet<&str> = checked.lines().collect();
    let id = |sig: &solana_signature::Signature| format!("{vault} {sig}");
    sigs.retain(|sig| !checked.contains(id(sig).as_str()));
    let log = fs::OpenOptions::new().append(true).create(true).mode(0o600).open(&path).ok();
    // Fetch in parallel; every fetch must succeed.
    let per = sigs.len().div_ceil(FETCH_THREADS).max(1);
    // Errors cross threads as strings: Box<dyn Error> is not Send.
    let (log, id) = (&log, &id);
    let results: Vec<Result<Vec<Signed>, String>> = std::thread::scope(|scope| {
        let handles: Vec<_> = sigs
            .chunks(per)
            .map(|chunk| {
                scope.spawn(move || {
                    chunk
                        .iter()
                        .map(|sig| {
                            let found = verified_in_tx(c, sig, &vault, &key).map_err(|e| format!("{sig}: {e}"))?;
                            if let (true, Some(mut log)) = (found.is_empty(), log.as_ref()) {
                                let _ = log.write_all(format!("{}\n", id(sig)).as_bytes());
                            }
                            Ok(found)
                        })
                        .collect::<Result<Vec<_>, String>>()
                })
            })
            .collect();
        handles.into_iter().map(|h| h.join().unwrap().map(|v| v.into_iter().flatten().collect())).collect()
    });
    let mut signed = vec![];
    for r in results {
        signed.extend(r?);
    }
    Ok(signed)
}

fn verified_in_tx(c: &Ctx, sig: &solana_signature::Signature, vault: &Address, key: &core::Key) -> Res<Vec<Signed>> {
    use solana_rpc_client_types::config::RpcTransactionConfig;
    let tx = retry(|| {
        c.rpc.get_transaction_with_config(
            sig,
            RpcTransactionConfig {
                encoding: Some(UiTransactionEncoding::Base64),
                commitment: Some(CommitmentConfig::confirmed()),
                // The newest format. If a cluster accepts a newer one, anyone
                // can make a vault's history unreadable with it.
                max_supported_transaction_version: Some(1),
            },
        )
    })?;
    signed_in(&tx.transaction, &c.program, vault, key)
}

/// Requests `key` really signed in one transaction: in its own instructions or
/// in calls from other programs, with accounts from lookup tables resolved.
/// Anything the RPC left out is an error, never "nothing signed".
fn signed_in(tx: &EncodedTransactionWithStatusMeta, program: &Address, vault: &Address, key: &core::Key) -> Res<Vec<Signed>> {
    let meta = tx.meta.as_ref().ok_or("no transaction metadata")?;
    let inner = match (&meta.inner_instructions, &meta.compute_units_consumed) {
        (OptionSerializer::Some(inner), _) => inner.as_slice(),
        // A transaction that failed to load only paid its fee. Every call
        // costs compute, so 0 units means no program ran and no inner call
        // exists. Anyone can land one that lists this vault, so it must not
        // count as unreadable.
        (_, OptionSerializer::Some(0)) => &[],
        _ => return Err("no inner instructions recorded".into()),
    };
    let message = tx.transaction.decode().ok_or("cannot decode transaction")?.message;
    let mut keys = message.static_account_keys().to_vec();
    if let OptionSerializer::Some(loaded) = &meta.loaded_addresses {
        for a in loaded.writable.iter().chain(&loaded.readonly) {
            keys.push(Address::from_str(a)?);
        }
    }
    let mut calls: Vec<(u8, Vec<u8>, Vec<u8>)> =
        message.instructions().iter().map(|ix| (ix.program_id_index, ix.accounts.clone(), ix.data.clone())).collect();
    for ix in inner.iter().flat_map(|i| &i.instructions) {
        let UiInstruction::Compiled(ix) = ix else { return Err("unexpected parsed instruction".into()) };
        calls.push((ix.program_id_index, ix.accounts.clone(), bs58::decode(&ix.data).into_vec()?));
    }
    let resolve = |i: u8| keys.get(i as usize).ok_or("cannot resolve an account");
    let mut out = vec![];
    for (program_index, accounts, data) in calls {
        if resolve(program_index)? != program {
            continue;
        }
        let accounts = accounts.into_iter().map(|i| Ok(resolve(i)?.to_bytes())).collect::<Res<Vec<_>>>()?;
        let Some(digest) = core::signed_digest(program.as_array(), vault.as_array(), key, &data, &accounts) else { continue };
        // Verified, so the layout is known: [1, amount, ...] with accounts
        // vault, recipient, refund; or [2, ...] with accounts vault, recipient.
        let to = Address::new_from_array(accounts[1]);
        out.push(if data[0] == 1 {
            let amount = u64::from_le_bytes(data[1..9].try_into()?);
            Signed { digest, refund: Some(Address::new_from_array(accounts[2])), what: format!("split {} to {to}", sol(amount)) }
        } else {
            Signed { digest, refund: None, what: format!("close to {to}") }
        });
    }
    Ok(out)
}

/// Commit `index` to signing only `digest`. Refuses if the ledger or the
/// chain shows it signed anything else. Persisted before signing. `ledger` is
/// the locked ledger file.
fn reserve(c: &Ctx, ledger: &mut fs::File, index: u32, digest: &[u8; 32], refund: Option<u32>) -> Res<()> {
    let want = hex(digest);
    let prior = ledger_entry(c, index)?;
    if prior.as_ref().is_some_and(|e| e.digest != want) {
        return Err(format!("key {index} already signed a different request; refusing").into());
    }
    // Checked on a retry too: an entry does not prove that the key signed it,
    // and another client of this seed may have signed something else since.
    if let Some(s) = signed_on_chain(c, index)?.iter().find(|s| s.digest != *digest) {
        return Err(format!("key {index} signed a different request on-chain: {}; only that can be repeated", s.what).into());
    }
    check_same_file(ledger, &ledger_path(c))?;
    if prior.is_some() {
        return Ok(()); // exact retry: same signature, safe
    }
    let refund = refund.map_or("-".to_string(), |r| r.to_string());
    ledger.write_all(format!("{index} {want} {refund}\n").as_bytes())?;
    ledger.sync_all()?;
    // A new file is durable only once its directory is synced too.
    fs::File::open(&c.home)?.sync_all()?;
    Ok(())
}

/// A key may hold funds only if it never signed: no ledger entry and no
/// spend in its on-chain history.
fn unsigned(c: &Ctx, index: u32) -> Res<bool> {
    Ok(ledger_entry(c, index)?.is_none() && signed_on_chain(c, index)?.is_empty())
}

/// First index at or after `from` that is unopened, has no ledger entry and
/// is not claimed by a pending split.
pub(crate) fn first_fresh(c: &Ctx, from: u32) -> Res<u32> {
    let reserved = reserved(c)?;
    let mut start = from;
    while start < MAX_INDEX {
        let addrs: Vec<Address> = (start..start + BATCH).map(|i| vault(c, i).0).collect();
        for (i, (st, _)) in (start..).zip(states(c, &addrs)?) {
            if st == VaultState::Fresh && !reserved.iter().any(|r| r.0 == i) && ledger_entry(c, i)?.is_none() {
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
    let account = c.rpc.get_account_with_commitment(to, c.rpc.commitment())?.value;
    if let Some(a) = &account
        && core::vault_state(Some((a.owner.as_array(), &a.data)), c.program.as_array()) == VaultState::Spent
    {
        return Err(format!("{to} is a spent vault; SOL sent there is lost").into());
    }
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

/// Most the CLI pays per compute unit, in micro-lamports: 0.001 SOL for a
/// spend. The RPC suggests the price, so it must not be able to drain the payer.
const MAX_CU_PRICE: u64 = 25_000_000;

/// Median recent priority fee for these accounts, in micro-lamports per CU.
fn priority_fee(c: &Ctx, accounts: &[Address]) -> u64 {
    let mut fees: Vec<u64> = c
        .rpc
        .get_recent_prioritization_fees(accounts)
        .map(|f| f.into_iter().map(|f| f.prioritization_fee).collect())
        .unwrap_or_default();
    fees.sort_unstable();
    fees.get(fees.len() / 2).copied().unwrap_or(0).min(MAX_CU_PRICE)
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
    // Pending splits leave unopened gaps, so look past the first fresh index
    // until the end of a batch is unused.
    for start in (0..MAX_INDEX).step_by(BATCH as usize) {
        let addrs: Vec<Address> = (start..start + BATCH).map(|i| vault(c, i).0).collect();
        let found = states(c, &addrs)?;
        for ((i, addr), (st, lamports)) in (start..).zip(&addrs).zip(&found) {
            if *st == VaultState::Open {
                println!("{i:>5}  {addr}  {}", sol(spendable(c, *lamports)?));
            }
        }
        if found.iter().rev().take(GAP).all(|(st, _)| *st == VaultState::Fresh) {
            break;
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
    let _lock = lock_ledger(&ledger_path(c))?;
    check_not_reserved(c, index)?;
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
    let mut ledger = lock_ledger(&ledger_path(c))?;
    let (from, ..) = vault(c, index);
    let (st, balance) = state(c, index)?;
    if st != VaultState::Open {
        return Err(format!("vault {index} is not open").into());
    }
    if amount > spendable(c, balance)? {
        return Err(format!("vault {index} holds {}", sol(spendable(c, balance)?)).into());
    }
    check_not_reserved(c, index)?;
    // A retry reuses the refund vault this index already committed to.
    let refund_index = match ledger_entry(c, index)?.and_then(|e| e.refund) {
        Some(r) => r,
        // The ledger was lost: take the refund vault from the signed split.
        None => match signed_on_chain(c, index)?.iter().find_map(|s| s.refund) {
            Some(addr) => (0..MAX_INDEX)
                .find(|&i| vault(c, i).0 == addr)
                .ok_or_else(|| format!("key {index} signed a split with unknown refund vault {addr}"))?,
            None => first_fresh(c, index + 1)?,
        },
    };
    let (refund, ..) = vault(c, refund_index);
    let refund_state = state(c, refund_index)?.0;
    if !matches!(refund_state, VaultState::Fresh | VaultState::Open) {
        return Err(format!("refund vault {refund_index} is already spent, so this split can never succeed").into());
    }
    check_recipient(c, &to, &[from, refund], amount)?;
    let digest = core::split_digest(c.program.as_array(), from.as_array(), amount, to.as_array(), refund.as_array());
    reserve(c, &mut ledger, index, &digest, Some(refund_index))?;
    // Open the refund vault in its own tx so the spend fits in 1232 bytes.
    if refund_state == VaultState::Fresh {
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
    let mut ledger = lock_ledger(&ledger_path(c))?;
    let (from, ..) = vault(c, index);
    let (st, balance) = state(c, index)?;
    if st != VaultState::Open {
        return Err(format!("vault {index} is not open").into());
    }
    check_not_reserved(c, index)?;
    check_recipient(c, &to, &[from], spendable(c, balance)?)?;
    let digest = core::close_digest(c.program.as_array(), from.as_array(), to.as_array());
    reserve(c, &mut ledger, index, &digest, None)?;
    let ix = Instruction {
        program_id: c.program,
        accounts: vec![AccountMeta::new(from, false), AccountMeta::new(to, false)],
        data: core::close_data(&core::sign(&c.seed, c.program.as_array(), index, &digest)),
    };
    send(c, SPEND_CU, &[from, to], vec![ix])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = env::temp_dir().join(format!("pq-vault-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn only_a_missing_ledger_is_empty() {
        let dir = scratch("ledger");
        let path = dir.join("ledger");
        assert!(read_ledger(&path).unwrap().is_empty());
        let digest = "ab".repeat(32);
        fs::write(&path, format!("0 {digest} 1\n3 {digest} -\n4 {digest}\n")).unwrap();
        let entries = read_ledger(&path).unwrap();
        assert_eq!(entries.iter().map(|(i, e)| (*i, e.refund)).collect::<Vec<_>>(), [(0, Some(1)), (3, None), (4, None)]);
        // Truncated by a crash, damaged, or not readable at all.
        for bad in [format!("0 {}\n", &digest[..40]), "0\n".into(), "0 abcd -\n".into(), format!("x {digest} -\n"), format!("0 {digest} ?\n")] {
            fs::write(&path, bad).unwrap();
            assert!(read_ledger(&path).is_err());
        }
        // "0 <digest> 12\n" cut short still looks like an entry.
        for bad in [format!("0 {digest} 1"), format!("0 {digest}"), format!("0 {digest} 12\n1 {digest} 3")] {
            fs::write(&path, bad).unwrap();
            assert!(read_ledger(&path).is_err());
        }
        fs::write(&path, [0xff, 0xfe]).unwrap();
        assert!(read_ledger(&path).is_err());
        assert!(read_ledger(&dir).is_err(), "a directory is not an empty ledger");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn one_command_holds_the_ledger_at_a_time() {
        let dir = scratch("lock");
        let path = dir.join("ledger");
        let held = lock_ledger(&path).unwrap();
        let other = fs::File::open(&path).unwrap();
        assert!(other.try_lock().is_err());
        assert!(read_ledger(&path).unwrap().is_empty(), "the holder can still read it");
        check_same_file(&held, &path).unwrap();
        fs::write(dir.join("new"), "").unwrap();
        fs::rename(dir.join("new"), &path).unwrap();
        assert!(check_same_file(&held, &path).is_err(), "replaced while held");
        fs::remove_file(&path).unwrap();
        assert!(check_same_file(&held, &path).is_err(), "deleted while held");
        drop(held);
        other.try_lock().unwrap();
        fs::remove_dir_all(dir).unwrap();
    }

    fn digests(found: Res<Vec<Signed>>) -> Res<Vec<[u8; 32]>> {
        Ok(found?.iter().map(|s| s.digest).collect())
    }

    /// A transaction that fails to load lands with no inner instructions and
    /// 0 compute units. It must not lock the vault, but a real spend in its
    /// own instructions is public and still counts.
    #[test]
    fn a_transaction_that_never_ran_is_readable() {
        let (seed, program, recipient) = ([7; 32], Address::new_from_array([5; 32]), Address::new_from_array([3; 32]));
        let key = core::verifying_key(&seed, program.as_array(), 0);
        let vault = Address::new_from_array(core::vault_address(program.as_array(), &key).0);
        let digest = core::close_digest(program.as_array(), vault.as_array(), recipient.as_array());
        let accounts = vec![AccountMeta::new(vault, false), AccountMeta::new(recipient, false)];
        let run = |program_id: Address, data: Vec<u8>, units: serde_json::Value| {
            let ix = Instruction { program_id, accounts: accounts.clone(), data };
            let tx = Transaction::new_unsigned(Message::new(&[ix], Some(&Keypair::new().pubkey())));
            let tx: EncodedTransactionWithStatusMeta = serde_json::from_value(serde_json::json!({
                "transaction": [bs58::encode(bincode::serialize(&tx).unwrap()).into_string(), "base58"],
                "meta": {
                    "err": "ProgramAccountNotFound", "status": { "Err": "ProgramAccountNotFound" }, "fee": 5000,
                    "preBalances": [], "postBalances": [], "innerInstructions": null, "computeUnitsConsumed": units,
                },
            }))
            .unwrap();
            digests(signed_in(&tx, &program, &vault, &key))
        };
        let missing = Address::new_from_array([9; 32]);
        assert!(run(missing, vec![1], 0.into()).unwrap().is_empty());
        let close = core::close_data(&core::sign(&seed, program.as_array(), 0, &digest));
        assert_eq!(run(program, close, 0.into()).unwrap(), [digest]);
        assert!(run(missing, vec![1], 150.into()).is_err(), "it ran, so calls may be missing");
        assert!(run(missing, vec![1], serde_json::Value::Null).is_err(), "the RPC does not say");
    }

    /// Devnet accepts v1 transactions, so a spend can sit in one.
    #[test]
    fn history_reads_v1_transactions() {
        let (seed, program, recipient) = ([7; 32], Address::new_from_array([5; 32]), Address::new_from_array([3; 32]));
        let key = core::verifying_key(&seed, program.as_array(), 0);
        let vault = Address::new_from_array(core::vault_address(program.as_array(), &key).0);
        let (refund, amount) = (Address::new_from_array([4; 32]), 500_000_000);
        let digest = core::split_digest(program.as_array(), vault.as_array(), amount, recipient.as_array(), refund.as_array());
        let ix = Instruction {
            program_id: program,
            accounts: [vault, recipient, refund].map(|a| AccountMeta::new(a, false)).to_vec(),
            data: core::split_data(amount, &core::sign(&seed, program.as_array(), 0, &digest)),
        };
        let payer = Keypair::new();
        let message = solana_message::v1::Message::try_compile_with_config(&payer.pubkey(), &[ix], Default::default(), Default::default()).unwrap();
        let tx = solana_transaction::versioned::VersionedTransaction::try_new(solana_message::VersionedMessage::V1(message), &[&payer]).unwrap();
        let tx: EncodedTransactionWithStatusMeta = serde_json::from_value(serde_json::json!({
            "transaction": [bs58::encode(wincode::serialize(&tx).unwrap()).into_string(), "base58"],
            "version": 1,
            "meta": {
                "err": null, "status": { "Ok": null }, "fee": 0, "preBalances": [], "postBalances": [], "innerInstructions": [],
            },
        }))
        .unwrap();
        let found = signed_in(&tx, &program, &vault, &key).unwrap();
        assert_eq!((found.len(), found[0].digest, found[0].refund), (1, digest, Some(refund)));
        assert_eq!(found[0].what, format!("split 0.500000000 SOL to {recipient}"));
    }

    /// A failed transaction whose only vault spend is a call from another
    /// program, to a recipient that comes from a lookup table.
    #[test]
    fn history_reads_inner_instructions_and_lookup_tables() {
        let (seed, program, recipient) = ([7; 32], Address::new_from_array([5; 32]), Address::new_from_array([3; 32]));
        let key = core::verifying_key(&seed, program.as_array(), 0);
        let vault = Address::new_from_array(core::vault_address(program.as_array(), &key).0);
        let digest = core::close_digest(program.as_array(), vault.as_array(), recipient.as_array());
        let data = core::close_data(&core::sign(&seed, program.as_array(), 0, &digest));

        let payer = Keypair::new();
        let outer = Instruction {
            program_id: Address::new_from_array([9; 32]),
            accounts: vec![AccountMeta::new(vault, false), AccountMeta::new_readonly(program, false)],
            data: vec![],
        };
        let tx = Transaction::new_unsigned(Message::new(&[outer], Some(&payer.pubkey())));
        let keys = &tx.message.account_keys;
        let at = |a: &Address| keys.iter().position(|k| k == a).unwrap();
        let wire = bs58::encode(bincode::serialize(&tx).unwrap()).into_string();
        let inner = serde_json::json!([{ "index": 0, "instructions": [{
            "programIdIndex": at(&program), "accounts": [at(&vault), keys.len()],
            "data": bs58::encode(&data).into_string(), "stackHeight": 2,
        }] }]);
        let run = |inner: serde_json::Value, writable: &[String]| {
            let tx: EncodedTransactionWithStatusMeta = serde_json::from_value(serde_json::json!({
                "transaction": [wire, "base58"],
                "meta": {
                    "err": null, "status": { "Ok": null }, "fee": 0, "preBalances": [], "postBalances": [],
                    "innerInstructions": inner, "loadedAddresses": { "writable": writable, "readonly": [] },
                },
            }))
            .unwrap();
            digests(signed_in(&tx, &program, &vault, &key))
        };
        assert_eq!(run(inner.clone(), &[recipient.to_string()]).unwrap(), [digest]);
        assert!(run(inner, &[]).is_err(), "an account that cannot be resolved");
        assert!(run(serde_json::Value::Null, &[]).is_err(), "no inner instructions recorded");
        assert!(run(serde_json::json!([]), &[]).unwrap().is_empty());
    }
}
