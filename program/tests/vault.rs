//! End-to-end tests against the built `target/deploy/pq_vault.so`.
//! Run `cargo build-sbf --manifest-path program/Cargo.toml` first.

use litesvm::LiteSVM;
use pq_vault_core as core;
use solana_address::Address;
use solana_compute_budget_interface::ComputeBudgetInstruction;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;

const SOL: u64 = 1_000_000_000;
/// CU ceilings the bench must stay under; `split`/`close` are dominated by
/// Winternitz verification (~35k CU).
const MAX_OPEN_CU: u64 = 6_000;
const MAX_SPEND_CU: u64 = 40_000;
const MAX_TX_BYTES: usize = 1232;

struct Env {
    svm: LiteSVM,
    payer: Keypair,
    program: Address,
    seed: [u8; 32],
}

fn env() -> Env {
    let mut svm = LiteSVM::new();
    let program = Address::new_unique();
    let so = concat!(env!("CARGO_MANIFEST_DIR"), "/../target/deploy/pq_vault.so");
    svm.add_program(program, &std::fs::read(so).expect("run cargo build-sbf first"))
        .unwrap();
    let payer = Keypair::new();
    svm.airdrop(&payer.pubkey(), 100 * SOL).unwrap();
    Env { svm, payer, program, seed: [42; 32] }
}

impl Env {
    fn vault(&self, index: u32) -> (Address, u8, core::Key) {
        let key = core::verifying_key(&self.seed, self.program.as_array(), index);
        let (addr, bump) = core::vault_address(self.program.as_array(), &key);
        (Address::new_from_array(addr), bump, key)
    }

    fn send(&mut self, ixs: &[Instruction]) -> Result<litesvm::types::TransactionMetadata, String> {
        // Fresh blockhash per send so identical instructions are new transactions.
        self.svm.expire_blockhash();
        let tx = self.tx(ixs);
        self.svm.send_transaction(tx).map_err(|e| format!("{:?}", e.err))
    }

    fn tx(&self, ixs: &[Instruction]) -> Transaction {
        let msg = Message::new_with_blockhash(ixs, Some(&self.payer.pubkey()), &self.svm.latest_blockhash());
        Transaction::new(&[&self.payer], msg, self.svm.latest_blockhash())
    }

    fn open_ix(&self, index: u32) -> Instruction {
        let (vault, bump, key) = self.vault(index);
        Instruction {
            program_id: self.program,
            accounts: vec![
                AccountMeta::new(self.payer.pubkey(), true),
                AccountMeta::new(vault, false),
                AccountMeta::new_readonly(solana_system_interface::program::ID, false),
            ],
            data: core::open_data(bump, &key),
        }
    }

    /// Open vault `index` and deposit `lamports` in one transaction.
    fn open(&mut self, index: u32, lamports: u64) -> u64 {
        let (vault, ..) = self.vault(index);
        let deposit = solana_system_interface::instruction::transfer(&self.payer.pubkey(), &vault, lamports);
        let meta = self.send(&[self.open_ix(index), deposit]).unwrap();
        meta.compute_units_consumed
    }

    fn split_ix(&self, index: u32, signed: u64, sent: u64, recipient: Address, refund: Address) -> Instruction {
        let (vault, ..) = self.vault(index);
        let digest = core::split_digest(
            self.program.as_array(),
            vault.as_array(),
            signed,
            recipient.as_array(),
            refund.as_array(),
        );
        let sig = core::sign(&self.seed, self.program.as_array(), index, &digest);
        Instruction {
            program_id: self.program,
            accounts: vec![
                AccountMeta::new(vault, false),
                AccountMeta::new(recipient, false),
                AccountMeta::new(refund, false),
            ],
            data: core::split_data(sent, &sig),
        }
    }

    fn close_ix(&self, index: u32, recipient: Address) -> Instruction {
        let (vault, ..) = self.vault(index);
        let digest = core::close_digest(self.program.as_array(), vault.as_array(), recipient.as_array());
        Instruction {
            program_id: self.program,
            accounts: vec![AccountMeta::new(vault, false), AccountMeta::new(recipient, false)],
            data: core::close_data(&core::sign(&self.seed, self.program.as_array(), index, &digest)),
        }
    }

    fn balance(&self, a: &Address) -> u64 {
        self.svm.get_balance(a).unwrap_or(0)
    }
}

fn custom(code: u32) -> String {
    format!("InstructionError(0, Custom({code}))")
}

#[test]
fn open_split_close() {
    let mut e = env();
    let rent = e.svm.minimum_balance_for_rent_exemption(41);
    let open_cu = e.open(0, 2 * SOL);
    e.open(1, 0);
    let (v0, ..) = e.vault(0);
    let (v1, ..) = e.vault(1);
    assert_eq!(e.balance(&v0), rent + 2 * SOL);
    assert_eq!(e.svm.get_account(&v0).unwrap().data, e.vault(0).2.to_vec());

    let alice = Address::new_unique();
    let split = e.split_ix(0, SOL / 2, SOL / 2, alice, v1);
    let split_cu = e.send(&[split.clone()]).unwrap().compute_units_consumed;
    assert_eq!(e.balance(&alice), SOL / 2);
    assert_eq!(e.balance(&v1), rent + 2 * SOL - SOL / 2);
    assert_eq!(e.balance(&v0), rent, "spent vault stays as a rent-only tombstone");
    assert_eq!(e.svm.get_account(&v0).unwrap().data, vec![0u8; 41], "tombstone key is zeroed");

    // Replaying the same signature in a new transaction finds no vault.
    assert_eq!(e.send(&[split]).unwrap_err(), custom(1));

    let bob = Address::new_unique();
    let close_cu = e.send(&[e.close_ix(1, bob)]).unwrap().compute_units_consumed;
    assert_eq!(e.balance(&bob), 2 * SOL - SOL / 2);
    assert_eq!(e.balance(&v1), rent);

    println!("CU  open+deposit tx: {open_cu}  split: {split_cu}  close: {close_cu}");
    assert!(open_cu <= MAX_OPEN_CU, "open used {open_cu} CU");
    assert!(split_cu <= MAX_SPEND_CU, "split used {split_cu} CU");
    assert!(close_cu <= MAX_SPEND_CU, "close used {close_cu} CU");
}

#[test]
fn rejects_tampering() {
    let mut e = env();
    e.open(0, SOL);
    e.open(1, 0);
    let (v1, ..) = e.vault(1);
    let alice = Address::new_unique();

    // Amount changed after signing.
    assert_eq!(e.send(&[e.split_ix(0, 1, SOL, alice, v1)]).unwrap_err(), custom(0));

    // Recipient swapped after signing.
    let mut ix = e.split_ix(0, 1, 1, alice, v1);
    ix.accounts[1] = AccountMeta::new(Address::new_unique(), false);
    assert_eq!(e.send(&[ix]).unwrap_err(), custom(0));

    // One flipped signature byte.
    let mut ix = e.split_ix(0, 1, 1, alice, v1);
    ix.data[100] ^= 1;
    assert_eq!(e.send(&[ix]).unwrap_err(), custom(0));

    // Signature from another key over the right digest.
    let mut ix = e.split_ix(0, 1, 1, alice, v1);
    let (v0, ..) = e.vault(0);
    let digest = core::split_digest(e.program.as_array(), v0.as_array(), 1, alice.as_array(), v1.as_array());
    ix.data[9..].copy_from_slice(&core::sign(&e.seed, e.program.as_array(), 7, &digest));
    assert_eq!(e.send(&[ix]).unwrap_err(), custom(0));

    // Refund to a plain address would strand funds.
    assert_eq!(e.send(&[e.split_ix(0, 1, 1, alice, alice)]).unwrap_err(), custom(2));

    // More than the vault holds.
    assert_eq!(e.send(&[e.split_ix(0, 100 * SOL, 100 * SOL, alice, v1)]).unwrap_err(), custom(3));

    // Paying the vault to itself.
    assert_eq!(e.send(&[e.close_ix(0, v0)]).unwrap_err(), custom(4));

    // After all that the vault is untouched and still spendable.
    let rent = e.svm.minimum_balance_for_rent_exemption(41);
    assert_eq!(e.balance(&v0), rent + SOL);
    e.send(&[e.close_ix(0, alice)]).unwrap();
}

/// A closed vault's key is public. Reopening it would let the old
/// signature verify again, so a tombstone must block `open` for good.
#[test]
fn spent_vault_cannot_reopen_or_replay() {
    let mut e = env();
    e.open(0, SOL);
    let (v0, ..) = e.vault(0);
    let alice = Address::new_unique();
    let close = e.close_ix(0, alice);
    e.send(&[close.clone()]).unwrap();

    assert!(e.send(&[e.open_ix(0)]).is_err(), "tombstone must not reopen");
    // Someone tops up the tombstone; the old close still cannot move it.
    e.svm.airdrop(&v0, SOL).unwrap();
    assert_eq!(e.send(&[close]).unwrap_err(), custom(1));
    // Nor can it be used as a refund target.
    e.open(1, SOL);
    assert_eq!(e.send(&[e.split_ix(1, 1, 1, alice, v0)]).unwrap_err(), custom(2));
}

#[test]
fn prefunded_address_still_opens() {
    let mut e = env();
    let (v0, ..) = e.vault(0);
    // A griefer's 1-lamport transfer to the address before it opens.
    e.svm
        .set_account(v0, solana_account::Account { lamports: 1, ..Default::default() })
        .unwrap();
    e.open(0, SOL);
    assert!(e.svm.get_account(&v0).unwrap().owner == e.program);
}

#[test]
fn spend_tx_fits_with_priority_fee() {
    let e = env();
    let (v1, ..) = e.vault(1);
    let tx = e.tx(&[
        ComputeBudgetInstruction::set_compute_unit_limit(MAX_SPEND_CU as u32),
        ComputeBudgetInstruction::set_compute_unit_price(1),
        e.split_ix(0, 1, 1, Address::new_unique(), v1),
    ]);
    let size = bincode::serialize(&tx).unwrap().len();
    println!("split tx with compute budget: {size} bytes (limit {MAX_TX_BYTES})");
    assert!(size <= MAX_TX_BYTES);
}
