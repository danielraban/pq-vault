# Quantum Vault: post-quantum SOL custody on Solana

This document explains what Quantum Vault is, why it exists, how it works, how fast it is, where its limits are, and every step taken to build and deploy it. Every number here was measured during the build; where something was not measured, it says so.

**Status:** live on Solana devnet. Unaudited. Do not deposit real funds.

| | |
|---|---|
| Program ID (devnet) | `4ukQLsjHRwpygSiYqSoHobE9rTC9kokimZV1Wt2ANk5s` |
| App | https://vault.daniel.london |
| Source | https://github.com/danielraban/pq-vault (MIT) |
| Signature scheme | `solana-winternitz` 0.3.0: DKKW25 target-sum Winternitz over Keccak-256 |
| Spend cost | 35,735 CU (split), 35,138 CU (close), 0.000005 SOL fee |
| Program size | 14,880 bytes |

---

## 1. The threat

Every normal Solana account is an Ed25519 public key. Ed25519 security rests on the elliptic-curve discrete logarithm problem. Shor's algorithm, run on a large fault-tolerant quantum computer, solves that problem in polynomial time. Such a machine could derive the private key of any address from the address itself, because on Solana **the address is the public key**. Bitcoin and Ethereum addresses are hashes of keys that are revealed only when spending, but Solana addresses expose the key from the start, so every funded Solana account is exposed the day that machine exists.

Nobody knows when that day is, and estimates vary widely. The risk matters today for funds that must stay safe for a long time (cold storage, treasuries, inheritance): an attacker only needs to be early once.

Hash functions are different. The best known generic quantum attack on a hash is Grover's search, which gives only a square-root speedup. Signatures built only from hash functions are the most conservative post-quantum option: their security reduces to properties of the hash, with no number-theory assumption that a new algorithm could break.

Solana's runtime cannot be changed from a user program. Transactions are still signed with Ed25519. What a program *can* do is hold funds in accounts that only it controls, and release them only when a hash-based signature checks out. That is this project.

## 2. How Winternitz one-time signatures work

A Winternitz one-time signature (WOTS) key is a set of secret random strings. The public key is what you get by hashing each string many times in a chain.

- **Key generation.** Pick 36 random secrets. Hash each one 15 times (16 positions, w = 4 bits). The 36 chain ends are hashed together into one value, the public "leaf".
- **Signing.** Hash the message into 36 four-bit digits. For digit *d* in chain *i*, publish secret *i* hashed *d* times.
- **Verifying.** For each chain, hash the published value the remaining *15 − d* times. If every chain ends at the public key, the signature is valid.

A forger who wants to sign a different message would need some chain at a *lower* position than the one published, which means inverting the hash. Classic WOTS adds checksum chains to make that impossible. The scheme used here, from Drake, Khovratovich, Kudinov and Wagner (DKKW25, ePrint 2025/055), replaces the checksum with a **target sum**: the signer tries random salts until the 36 digits add up to exactly 297. Two different digit vectors with the same sum cannot both be "higher or equal" in every position, so one signature never lets you compute another. The verifier does a fixed 243 chain steps.

**One-time is the hard rule.** Each signature reveals part of the chains. Two signatures over different messages from the same key reveal enough to forge a third. Everything in the vault design and the clients exists to make sure a key signs exactly one message.

### Parameters (from `solana-winternitz` 0.3.0)

| Item | Value | Why |
|---|---|---|
| Chains | 36 four-bit digits | 144 bits of message encoding |
| Chain element | 23 bytes (184 bits) | ≥ 183 bits needed by DKKW25 eq. 15 |
| Salt | 21 bytes | ≥ 168 bits, eq. 14 |
| Public parameter P | 18 bytes | ≥ 142 bits, eq. 16; separates keys |
| Public key | 41 bytes (leaf 23 + P 18) | |
| Signature | 849 bytes (salt 21 + 36 × 23) | fits in one transaction |
| Hash | Keccak-256, truncated | native `sol_keccak256` syscall |

Every hash call carries a domain tweak (role, leaf, chain, position), so chain steps, leaf hashes and message hashes can never collide with each other. Keccak's sponge construction has no length-extension property, which makes truncation straightforward.

### Why not the older vault

An earlier open-source "Winternitz vault" for Solana exists (`solana-winternitz-vault`, January 2025). It depends on `solana-winternitz` 0.1.x: plain 224-bit Keccak WOTS **without a checksum**. The 0.3.0 crate's own README says 0.1.x "must not be used". So this project does not fork that vault. It writes a new program on the 0.3.0 scheme, and the instruction layout differs to suit it.

## 3. Vault design

### Accounts

A vault is a program-derived address (PDA) owned by the vault program:

```
seeds = ["vault", leaf (23 bytes), parameter (18 bytes)]
data  = the 41-byte verifying key
```

The address follows from the key alone, so clients never need to store addresses. The data holds the key, so a spend needs no PDA derivation: the program only checks that the account is owned by itself and is 41 bytes long. Only this program can write that data, so the stored key is authentic.

### Instructions

| Tag | Data after the tag | Accounts | Effect |
|---|---|---|---|
| 0 `open` | bump (1) ‖ key (41) | payer (signer, writable), vault (writable), system program | Creates the vault PDA, rent-exempt, and stores the key |
| 1 `split` | amount u64 LE (8) ‖ signature (849) | vault, recipient, refund vault (all writable) | Sends `amount` to recipient, the rest to the refund vault, leaves a tombstone |
| 2 `close` | signature (849) | vault, recipient (writable) | Sends everything to recipient, leaves a tombstone |

Deposits are plain System Program transfers to the vault address. The app puts `open` and the deposit in one transaction.

### What the signature signs

The program computes the signed digest on-chain from the accounts it was given:

```
split: keccak256("pq-vault/v1" ‖ program_id ‖ vault ‖ 0x01 ‖ amount_le ‖ recipient ‖ refund)
close: keccak256("pq-vault/v1" ‖ program_id ‖ vault ‖ 0x02 ‖ recipient)
```

The signature is therefore bound to one program, one vault, one amount and one destination. Someone who copies a pending transaction from the mempool cannot redirect the funds, change the amount, or replay it against another vault or deployment. Tests cover each of these (section 8).

### Why every spend empties the vault

A key may sign once. So a spend always empties the vault: `split` moves the remainder to a **fresh** vault with a new key, and `close` sends everything out. The program enforces that the refund account is itself an open vault. Otherwise a typo could send the change to an address no instruction can ever move again.

### Spent vaults become tombstones

A spend does not delete the vault account. It zeroes the stored key and leaves the account holding exactly its rent-exempt minimum (0.00118 SOL for 41 bytes, read from the Rent sysvar at spend time). That tombstone stays forever, for two reasons:

- **No reopening.** The key is public once its `open` lands. If spending deleted the account, anyone could `open` the same address again, and the old spend signature would verify against it again because nothing in the digest changes. A tombstone is owned by the program, so the System Program refuses to create an account there, and a zeroed key matches no signature. The test `spent_vault_cannot_reopen_or_replay` covers this.
- **Stateless freshness.** Every address is in one of three states: no account (key never used), open, or tombstone (spent). Clients learn a key's state from the account alone, in batches of 100 per RPC call, with no transaction-history lookups. This works on any RPC, including ones that prune history.

The cost is the locked rent per spend. That price buys the safety above, and it is the only fee the design adds.

### Opening is grief-proof

`open` uses the System Program's `CreateAccountAllowPrefund`. If someone sends one lamport to a vault address before it opens, the account still opens; with plain `CreateAccount` that would block the vault forever. The program never derives the PDA itself: `invoke_signed` with the seeds makes the runtime check the address.

### Other checks

- Vault must be owned by the program, 41 bytes long, with a non-zero key; else error 1 `NotVault`. This also covers replays against a tombstone.
- Recipient or refund equal to the vault: error 4 `SameAccount`.
- Amount greater than the vault balance: error 3 `InsufficientFunds`.
- Exact instruction lengths, else `InvalidInstructionData`.
- Bad signature: error 0 `BadSignature`.

## 4. Speed

The program is written with **Pinocchio** 0.12: zero-copy account access, `no_std`, no allocator (`no_allocator!`), no Borsh, no logging. Lamports move by direct writes to accounts the program owns, with no CPI. The only CPI is the one-time account creation in `open`. The release profile uses `lto = "fat"`, `codegen-units = 1` and `opt-level = 3`. The program crate is `cdylib`-only, because adding `lib` turns off LTO. Shared constants and digest code live in a separate `interface` crate instead.

### Measured compute units

| Instruction | LiteSVM | Devnet (program only) | Devnet (whole tx) |
|---|---:|---:|---:|
| `open` | n/a | 1,395 | 1,845 (with deposit and budget) |
| open + deposit tx | 1,545 | n/a | n/a |
| `split` | 35,733 | 35,735 | 36,035 |
| `close` | 35,138 | 35,138 | 35,438 |

Winternitz verification alone is about 34,800 CU (the crate's benchmark), so the vault logic, including the Rent sysvar read and tombstone write, costs about 300 to 900 CU. For scale: Solana's per-transaction limit is 1,400,000 CU, so a spend uses 2.5% of it.

Clients set the CU limit to 40,000 for spends and 6,000 for opens, just above measured use. A tight limit lowers the priority fee paid (priority fees are charged per requested CU) and makes the transaction easier for the scheduler to fit into a block.

### Transaction size

Solana transactions are capped at 1,232 bytes. A `split` with both compute-budget instructions is **1,179 bytes** (measured in tests), which leaves 53 bytes spare. That is why `split` does not also open the refund vault in the same transaction: clients send a small `open` first, then the spend.

### Binary and client sizes

- Program: 14,880 bytes on-chain (10,448 before tombstones; the Rent sysvar code is most of the difference).
- WASM signer: 165 KB raw, 60 KB gzipped (about 26 KB of that is the BIP39 word list and decoder). The SDK embeds it as base64 in its own lazily loaded chunk, which is 88 KB gzipped. The extra 28 KB buys one loading path that works in Node, Next.js and Vite with no setup. The chunk is content-hashed, so the CDN caches it forever.
- Web app: fully static export (no server). The largest JS chunk is 72 KB gzipped (the framework).

### Not measured

An Anchor version was not built, so no Anchor comparison is claimed. Browser signing time was not timed.

### Measured in production (vault.daniel.london)

| Metric | Result |
|---|---|
| Largest Contentful Paint (cold cache, no throttling) | 126 ms (TTFB 40 ms) |
| Cumulative Layout Shift | 0.00 |
| Lighthouse mobile: Accessibility / Best Practices / SEO | 100 / 100 / 100 (46 audits, 0 failed) |
| Console errors under the production CSP | 0 |

## 5. Scale

- **No shared state.** Each vault is its own account. Solana's Sealevel runtime runs transactions that touch disjoint accounts in parallel. Two users' vault spends never contend, and no global counter or config account serialises them. Throughput is bounded by the network, not by this program.
- **Stateless clients.** Vault discovery needs only the seed and an RPC node (section 6), so the app keeps no database and runs no backend. The web app is static files on a CDN.
- **RPC and fees.** The RPC URL is configuration (`PQ_VAULT_RPC`, `NEXT_PUBLIC_RPC`). Production should use a paid RPC. Priority fees are the median of `getRecentPrioritizationFees` over the accounts the transaction writes.
- **Cost per vault.** Rent for a 41-byte account is about 0.00118 SOL and comes back when the vault closes. Fees are the base 0.000005 SOL per signature plus any priority fee.

## 6. Key management

Real users cannot manage one random key per vault. So every key comes from **one 32-byte seed**:

```
key i   = SecretKey::generate(keccak-stream("pq-vault/key/v2"  ‖ program ‖ seed ‖ i))
salt i  = keccak-stream("pq-vault/salt/v2" ‖ program ‖ seed ‖ i ‖ digest)
```

The program ID is part of every key. The same seed therefore gives unrelated keys on devnet, on mainnet and on any redeploy. A key spent on one program can never count as fresh on another.

`keccak-stream` is Keccak-256 in counter mode, used as the CSPRNG callback the crate asks for. Deriving the salt from the seed and digest makes signing **deterministic**: signing the same digest twice gives byte-identical signatures. A retried transaction is therefore always safe, and retries need no extra state. This is the same idea as XMSS's PRF-derived randomness and RFC 6979's deterministic nonces. It is this project's design, not part of the crate, and it falls inside the unaudited scope.

### Never sign twice

A signature becomes public as soon as a transaction carrying it lands, even if that transaction then fails. Three layers stop a key from ever signing two *different* messages:

1. **Check before committing.** Clients refuse a request the program would reject before recording or signing anything: an amount that is zero, unparseable or over the balance; a recipient that is the vault or its refund vault; or a new recipient that would end up below the rent-exempt minimum. A program recipient gets a warning, because SOL sent to a program is lost (this Agave version accepts the credit).
2. **Ledger.** Before signing, the client records the one request the key may sign. The CLI uses `~/.pq-vault/ledger-<program>`, with the refund index. A command that changes state locks the file from its first check until it ends, and syncs the file and its directory before signing. Only a missing ledger counts as empty; one that is unreadable or damaged stops the command. The web uses `localStorage`, keyed by vault address and namespaced per program. A different request is refused, and the same request is allowed as a safe retry. Removing the seed from the browser leaves the ledger in place.
3. **Chain history.** Before signing for an open vault, clients list its **entire** transaction history at `confirmed` commitment, 1,000 entries per call, so a failure from a second ago is included. They fetch only the **failed** transactions. A successful spend would already have turned the vault into a tombstone, so for an open vault a revealed signature can only sit in a failed transaction. The shared `signed_digest` function rebuilds each earlier spend's digest and counts it **only if its WOTS signature verifies** against the vault's key. If any verified earlier digest differs from the new request, the client refuses. RPC calls retry with backoff on rate limits (in the web app this covers every call, in the RPC transport); history that still cannot be read means refuse, never "nothing signed". This covers a ledger lost to a new device or cleared storage. Forged entries cannot lock a vault because they do not verify, and dust transfers cannot because they are never fetched.

New vaults and change go only to **fresh** indices: no program account at the address, no ledger entry, and not reserved as the change vault of a pending split. Topping up an open vault is allowed only while its key has never signed.

Tested on devnet: a spend with too little compute (20,000 CU) landed as a failed transaction with its signature public, and the local ledger had no entry for it. Afterwards the CLI refused a close to a different address ("key 3 signed a different request on-chain; refusing") and refused a top-up ("key 3 is used and must never hold funds again"). It allowed only the identical retry, which then succeeded.

### Backup words

The seed backup is 24 BIP39 English words. They encode the 32-byte seed itself (BIP39 *entropy*) plus an 8-bit checksum, so words and hex are two spellings of the same seed, and backups made as hex still restore. They are not a wallet phrase: Phantom or Solflare would run the words through PBKDF2 and derive unrelated Ed25519 keys. Encoding and decoding live in `core`, so the CLI and the web app share them. `pq-vault restore` reads from stdin, which keeps the words out of shell history, and refuses to overwrite an existing seed.

### TypeScript SDK

`sdk/` holds the client that used to live inside the website, and the website now uses it, so there is one copy of the checks above. Three choices matter:

- **The ledger is a required argument.** The SDK ships one for browsers (`localStorage`, guarded by Web Locks across tabs) and one for Node (one file per vault, written and synced under a temporary name, then hard-linked into place, so exactly one writer wins). There is no in-memory version. A ledger has one write operation, "store if absent and return what is stored", and the client signs only if the returned record is its own request.
- **Requests are compared by digest,** the same 32 bytes the program checks, and not by their text.
- **Raw signing is a separate import,** `@pq-vault/sdk/unsafe`. It has no ledger and no history check.

A code review before the first push found eight problems in the SDK and its use by the site; all are fixed, and six have regression tests (not the directory sync or the cross-tab lock). The ones worth knowing:

- A pending send now reserves its change index. Before, a later open or send could take that index, and spending it locked the first vault for good.
- The history check also reads inner instructions and lookup-table accounts, and refuses if the RPC does not report them.
- `open` accepts the index to open, so repeating a call that timed out cannot deposit twice.
- The site converts old ledger entries under the same lock the ledger uses, so one tab cannot erase a record another tab just wrote.

The ledger stores amounts in lamports. Entries that the website wrote earlier used SOL text; the site converts them when a seed is unlocked and drops none.

### Storage

- **CLI:** the seed is 64 hex characters in `~/.pq-vault/seed`, created with mode 0600 and never overwritten.
- **Web:** the seed is encrypted with a passphrase (PBKDF2-SHA256, 600,000 iterations, then AES-256-GCM) in `localStorage`. The page shows the 24-word backup once, when the seed is created. Locking the app drops the seed from memory.
- **Fee payer:** a normal wallet (Phantom, Solflare, Backpack, through Wallet Standard) signs only as fee payer. It never controls vault funds. A quantum attacker who takes it can steal fee SOL and nothing more.

## 7. Security model and limits

What the design protects against:

- Theft by anyone who can break Ed25519, including a quantum attacker: vault funds move only on a valid WOTS signature.
- Mempool front-running and redirection: the digest binds amount and destinations.
- Replay across vaults, programs or after a spend, including by reopening a spent vault (tombstones).
- Griefing a vault address before it opens.
- Signing twice after a lost ledger or a failed transaction (history check).

What it does **not** protect against, stated plainly:

1. **The upgrade authority.** While the program is upgradeable, its upgrade authority is an Ed25519 key (`4TkPhByjfmZG8jfg3cRDJgcM5biKBACpZqxVwrzaRcRc` on devnet). Whoever holds it, or breaks it, can replace the program and drain every vault. Before any mainnet funds, the program **must** be made immutable: `solana program set-upgrade-authority <ID> --final`. That is on the mainnet checklist (section 10).
2. **No audit.** Neither `solana-winternitz` 0.3.0 (its README says "Unaudited") nor this program has had a third-party audit.
3. **Seed theft.** Anyone with the seed controls every vault. A browser is a weaker place to keep it than an offline machine; a hardware signer would be the real-product answer.
4. **Fee payer availability.** Spending needs some Ed25519 account to pay fees. If Ed25519 falls entirely, fee payment needs another path. That is a Solana protocol question that no user program can solve.
5. **Parameter security.** The security level comes from the crate's DKKW25 parameter choices (table in section 2). This project did not analyse those parameters independently.
6. **Sends to tombstones.** Someone can still send SOL to a spent vault's address with a plain transfer. Those lamports sit in the tombstone and no instruction can move them. Clients never show spent addresses as deposit targets.
7. **Pruned history and the failed-spend check.** The history check in section 6 sees only what the RPC returns. A failed spend older than a pruning RPC keeps would be missed if the local ledger is also gone. Keeping the ledger, which the clients now do, is the main defence; on mainnet, use an RPC with full history.
9. **History spam.** Anyone can add entries to a vault's history. Successful dust transfers are listed but never fetched, at 1,000 per RPC call. Failed transactions are fetched; each costs the attacker a fee and slows the check down, but nothing caps it. The SDK remembers what it has checked while the client exists, so a retry resumes. The CLI retries each read for about a minute and saves nothing, because one wrong RPC answer on disk could hide a signature from later runs. Spam then only delays a spend, as long as the RPC keeps answering. On a rate-limited RPC that delay can be long: 10,000 failed transactions cost an attacker about 0.05 SOL and need 10,000 reads. Spam can never cause a second signature.
10. **A signature seen but never landed.** If a spend transaction is seen by an RPC node or leader but never lands, that party holds a valid signature that the chain never shows. If the local ledger is then lost and the owner signs a different request, the observer holds two signatures and can forge. No history check can detect a transaction that never landed, so the ledger is the only protection here. Do not clear browser storage or delete `~/.pq-vault` while a spend may be pending, and before signing on a new device, make sure no spend from that vault is still in flight elsewhere.
8. **A key whose only signed request cannot succeed.** If a failed request can never succeed (for example, it targets a recipient that later becomes invalid), the clients will refuse every other request for that key, so its funds stay put. This is deliberate: a stuck vault is better than a forgeable one.

## 8. Tests

`cargo test -p pq-vault` runs five LiteSVM tests against the real compiled `.so`:

| Test | Checks |
|---|---|
| `open_split_close` | Open with 2 SOL, split 0.5 SOL out, remainder lands in the next vault, old vault closed, replay rejected (`NotVault`), close the rest. Exact lamport accounting. CU ceilings: open ≤ 6,000, spend ≤ 40,000 |
| `rejects_tampering` | Amount changed, recipient swapped, one signature byte flipped, signature from another key, refund to a plain address, overdraw, paying the vault to itself. Each gives the exact error code, and the vault stays intact and spendable afterwards |
| `spent_vault_cannot_reopen_or_replay` | After a close: `open` on the tombstone fails, the old close replayed against a topped-up tombstone fails (`NotVault`), and the tombstone is refused as a refund target (`RefundNotVault`) |
| `prefunded_address_still_opens` | A 1-lamport griefing deposit does not block `open` |
| `spend_tx_fits_with_priority_fee` | A split with both compute-budget instructions is ≤ 1,232 bytes (1,179) |

Also run:

- `cargo test -p pq-vault-attack` forges against a key reused several times and asserts the **genuine** `solana-winternitz` verifier accepts it, that one signature resists forgery within a large budget, and that the brute force finds a small preimage. If this crate's reimplementation of the chain walk diverged, the forgery would be rejected and the test would fail.
- `cargo test -p pq-vault-core` covers deterministic keys, keys that differ per program, deterministic signatures, verification, rejection of a wrong digest, `signed_digest` counting real spends and ignoring forged signatures, changed recipients and other vaults, the 24-word backup (official BIP39 vector, round trip, bad checksum, unknown word, wrong length), and a fixed vector.
- `cargo test -p pq-vault-cli` covers the ledger parser (only a missing file is empty) and the history reader (inner instructions, lookup tables, missing metadata).
- `npm test` in `sdk/` loads the WASM build in Node and checks it produces the **same bytes** as native Rust for the shared vector `core/vector.txt` (vault address, bump and the full 858-byte split instruction).

- `npm test` in `sdk/` also runs the TypeScript client against a small in-memory chain. It checks that a different request is refused before the payer is asked to sign, whether the first one is in the ledger or only in chain history; that the ledger is written before signing, and a failed write signs nothing; that a retry sends identical bytes; that unreadable history refuses; and that 20 parallel writers of the file ledger leave one winner. `npm run test:package` installs the packed tarball in an empty project, type-checks against it and loads the signer.
- `npm run e2e` in `web/` drives the built app in Chromium against devnet: create a seed, open vault 0 with 0.02 SOL, send 0.005, withdraw the rest, then restore from the 24 words in a clean browser and find the same state. A test wallet registers through Wallet Standard and signs in Node, so the app has no test hooks. CI runs it on every push to `main` with a separate low-value devnet key, never the upgrade authority.

## 8a. Attacks you can run

The security claims are demonstrable, not just asserted. The `attack` crate
(native and WASM) and the `/attack` page run two real attacks; the forgery is
always checked by the genuine `solana-winternitz` verifier, so nothing is
trusted on the attack code's word.

### Key-reuse forgery

A one-time signature reveals each of the 36 hash chains at the position of
that chain's message digit. From `k` signatures by the same key, an attacker
knows the lowest revealed position per chain and can hash forward. To forge a
message, search salts until its target-sum digit vector dominates those
positions, then walk each chain forward. The result verifies.

Measured on an Apple-Silicon core at about 3.5M salts/s (one thread; the
exact salt count depends on the messages):

| Key reused | Salts to forge (seen) | Time (1 core) |
|---|---:|---:|
| 2× | ~3 × 10¹³ | GPU-hours — not run live |
| 3× | ~5 × 10⁷ to 5 × 10⁸ | seconds to minutes |
| 4× | ~1 × 10⁶ | ~0.3 s |
| 5× | ~2 × 10⁶ | ~0.6 s |

A single signature is **not** forgeable at any budget: every target-sum vector
that dominates the one revealed vector must equal it, so only the same message
can be signed. This is why the one-time rule is exactly enough, and why the
clients enforce it (tombstones, ledger, history). On devnet, `pq-vault attack
demo 4` opened a vault, forged a close to an attacker and the **deployed
program accepted it**: transaction
`4aQGDiogSHD8V9UDEKNLGNryULBJDLBhQSH7bhjkchxm4eW1MQJYbRUqE1e3Lh5NudGNVGBMn5cZoZcDu7FmsyFh`
(Status Ok, 35,142 CU — identical to a legitimate close), draining the vault
with a signature over a message its key never signed.

### Hash brute force

`pq-vault attack brute <bits>` and the page really invert a truncated
Keccak-256. At the measured ~4.3M hashes/s on one core:

| Target | Work | Time (1 core) |
|---|---:|---:|
| 24-bit preimage | 2²⁴ | ~4 s (demo) |
| 184-bit chain element (classical) | 2¹⁸⁴ | ~1.8 × 10⁴¹ years |
| Grover's square root (quantum) | 2⁹² | ~3.6 × 10¹³ years |

The universe is about 1.4 × 10¹⁰ years old. Even Grover's quantum speedup
leaves element inversion past the heat death of the universe, which is the
whole point: Shor breaks Ed25519, but nothing breaks the hash.

### Ed25519 exposure

A Solana address is itself an Ed25519 public key, exposed from the first
lamport (unlike Bitcoin and Ethereum, which hash it until you spend). Shor's
algorithm recovers the private key from it. This cannot be simulated at any
useful scale and the page says so; it is arithmetic, not a demo.

## 9. Build log

Everything below was run on macOS (Apple Silicon) on 29 December 2026.

### Toolchain

```sh
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal   # rustc 1.101.0
sh -c "$(curl -sSfL https://release.anza.xyz/stable/install)"                           # solana-cli 4.4.2 (Agave)
cargo build-sbf --install-only                                                           # platform-tools v1.57
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.131 --locked
```

### Research

- Read `solana-winternitz` 0.3.0 from crates.io (published 14 Nov 2026 by the original author, repo `blueshift-gg/solana-winternitz`, MIT): API, parameters and syscall binding.
- Read the 2025 `solana-winternitz-vault` and rejected it as a base (section 2).
- Read the Pinocchio 0.12, `pinocchio-system` 0.7.1 and LiteSVM 0.18.6 sources for the APIs used.

### Workspace

```
interface/  tags, seeds, error codes, digests (no_std; shared)
program/    the on-chain program (Pinocchio, cdylib)
core/       key derivation, signing, instruction data (native + WASM)
cli/        pq-vault command line client
web/        Next.js 16 static app
docs/       this writeup
```

### Build and test

```sh
cargo build-sbf --manifest-path program/Cargo.toml    # 14,880-byte pq_vault.so
cargo test -p pq-vault -p pq-vault-core -- --nocapture
cd web && npm run wasm && npm test && npm run build
```

### Devnet deploy

A dedicated deployer key was created in `.keys/` (gitignored), so the machine's global Solana config, which points at mainnet, was not touched. Every command passes `-u devnet` explicitly.

```sh
solana-keygen new -o .keys/devnet-deployer.json            # 4TkPhByjfmZG8jfg3cRDJgcM5biKBACpZqxVwrzaRcRc
solana program deploy target/deploy/pq_vault.so \
  --program-id .keys/program-keypair.json -u devnet -k .keys/devnet-deployer.json
```

Deploy transaction: `32KTg7qDBsKJYhQfbCND7sFG7aDDhrd6fHk8nArZTeJJa1cAe77vPB423vnJ6S8ndaL3NMtzCppAbEHVjCenA5Fz`

### End-to-end on devnet (CLI)

| Step | Transaction |
|---|---|
| open vault 0 with 0.3 SOL | `54TAkGrzkTQgfrACMdaHhSDdJ9vqcmdV3Q9axBeXRxsbrjyghwsfTv4r2DNmJ8SkXMwNorP32RLV6EcstXzriYCK` |
| open vault 1 (refund) | `4XhJBuFDQhhgNxeSagSqZoAxZZWEikiM1HcnviKQQvNzGGUvnPTkpctNgtAbWMDNoL4MWtv3pBc7R1pQHL5S62Kr` |
| split 0.1 SOL to a fresh address | `3NDk91KNwGoJE7k3NcKXUfgowsqjyQcTo5zo83HhqhEL8Zvi1k1Nr3bf1rz7H2MoE3BobaL5qDJNJ2hahiZAdSPS` |
| close vault 1 | `h1TqBNeaHeg1sR4N2yFRF8rVyEW6prjQMgrJHLEpDb594TPJfLfWyFHWY8LzDVHZTH8r6cWntEB5mF3TWS6VHvo` |
| reopen spent key 0 | refused by the client before any transaction |
| open vault 2 with 0.05 SOL | `4HRZojhqSGhtkfT1Mbviz8PhejtRfdjXroD19T3shMNNuHW6HF3SazGaqKjQEQKC4xHMcVxA8mx8NbyZwBK28gMV` |
| open vault 3 (refund), split 0.01 SOL | `65xmiTto1YNHi4tsJDPXAVpJh7VyzhEBefm8rUZ3HM4gwkBnhboT8UAqXAdRtgVzQxR5L6Q1Tus5NxcJCpxbXxuG`, `5SyZJFU1R8QECbcqoFQthgqo7nZba34Aj9noGjrcgMofSnhxsyyjcbJ242qdrDuSTdrUKKpWtoZGAYb11wiymsC4` |

Balances matched after each step: the recipient received exactly 0.1 SOL, and vault 1 held 0.2 SOL plus two rents (0.200870350 SOL).

### Web app

- Next.js 16.5.3 (same major as daniel.london) with `output: "export"`, React 19.2, `@solana/kit` 8, and Wallet Standard (`@wallet-standard/app`). No wallet-adapter UI kit.
- The WASM file is imported next to its JS, so the bundler emits it with a content hash for immutable caching.
- Security headers in `web/vercel.json`: a Content Security Policy that allows scripts only from self (`'unsafe-inline'` is needed for the static export's inline bootstrap, plus `'wasm-unsafe-eval'`) and network calls only to Solana RPC; `frame-ancestors 'none'`; HSTS; `no-referrer`.
- Hosted on Vercel as project `pq-vault` (root `web/`, linked to GitHub so every push to `main` deploys), at `vault.daniel.london` (DNS already on Vercel).
- **UI (redesigned 1 January 2027).** The first version had glowing animated chains, pill buttons and a slogan. The current one is plainer:
  - **Type and palette:** IBM Plex Sans for text and IBM Plex Mono for addresses, amounts and code, self-hosted by `next/font`. Flat indigo-black panels with thin rules. Violet marks actions, mint marks data and success.
  - **Brand art:** the vault emblem is in the hero, navigation bar, browser icons and share card.
  - **Signature figure:** a static server-rendered SVG, under "How it works", of one signature's shape: 36 hash chains of 16 links, with digits that sum to the target 297. Colours separate the links that stay secret, the links in the signature, and the links the verifier hashes.
  - **Pages:** `/sdk` and `/writeup` are rendered from `sdk/README.md` and this file at build time, so the site and the repository cannot disagree.
  - **Responsive:** mobile-first with breakpoints at 640 px and 1,024 px. Inputs are 16 px so iOS doesn't zoom, and no page scrolls sideways at 375 px.
  - **Measured locally:** Lighthouse mobile scores 100 for performance, accessibility, best practices and SEO. LCP is 1.5 s with simulated mobile throttling, and CLS is 0.
- A browser test restored the CLI's devnet seed, locally and again on the production site, and found the same vaults as the CLI. After the tombstone upgrade it found vaults 0 to 3 spent and next fresh index 4 from account state alone, which matches the CLI.

### Code review and fixes (same day)

A code review of the first version found seven problems. Each one was confirmed against the code and fixed. A further one turned up while testing the fixes. None ever held real funds; the program was devnet-only throughout.

| # | Finding | Fix |
|---|---|---|
| 1 | A closed vault could be reopened by anyone (its key is public), and the old spend signature then verified again. Clients also trusted reopened vaults. | Spends leave a tombstone that can never reopen (section 3). Clients classify vaults as fresh, open or spent from account state. |
| 2 | A spend that landed but failed made its signature public, and a lost or cleared ledger let the key sign a different request. "Use a different seed" deleted the ledger. | The ledger survives seed removal. Clients rebuild earlier spends from chain history with `ix_digest` and allow only an identical retry. Tested on devnet with a deliberately failed spend. |
| 3 | Keys did not depend on the program, so a key spent on devnet would count as fresh on mainnet. | Program ID in key and salt derivation (`/v2` tags). The ledger is namespaced per program. |
| 4 | Invalid requests (over the balance, unparseable amount) were recorded and signed before being checked, and the broadcast failure exposed the key. | Clients check amount, balance, recipient and rent before recording anything. |
| 5 | Freshness depended on an archival RPC keeping full history. | Tombstones make freshness an account-state question. |
| 6 | The vault scan made one history call per closed vault and could loop forever on RPC errors. | Batched account lookups (100 per call), capped at 10,000 indices, errors shown. |
| 7 | Mainnet settings could not work: one cluster name had to serve as both the RPC host and the wallet chain ID. | Explicit cluster map (RPC URL, `solana:devnet` / `solana:mainnet`, explorer link), validated at startup. |
| 8 | Found while testing: a new recipient below the rent-exempt minimum makes the spend fail after signing. | Rent check before committing. |

A second review, after those fixes, found three more:

| # | Finding | Fix |
|---|---|---|
| 9 | The history check trusted any well-formed spend instruction without checking its signature. Anyone could send a failing close with a garbage signature and lock the vault in both clients. | `signed_digest` counts a past spend only if its signature verifies against the vault's key. Tested on devnet: a forged close (`4SqtTMXW…`, failed with `BadSignature`) was ignored and the owner's close went through (`4tJE8GeS…`). |
| 10 | The history check read only the first 1,000 entries, one fetch at a time, and skipped transactions the RPC could not return. | Full pagination, parallel fetches, fail closed on any unreadable entry or past 10,000 entries. The genuine failed-spend test was repeated on vault 5 (`2XAMiGhP…`, `ComputationalBudgetExceeded`): a different request was refused and the identical retry succeeded (`3uJEyNXp…`). |
| 11 | Vaults opened under the first key derivation would no longer show in the clients. | No migration needed: a `getProgramAccounts` query found 4 vault accounts on the devnet program, all tombstones, none open. Recorded here as a breaking change to devnet key derivation (`/v2`). |

A third review found four more:

| # | Finding | Fix |
|---|---|---|
| 12 | The 10,000-entry history cap meant about 10,000 dust transfers (about 0.05 SOL in fees) could lock any vault for good. The earlier claim that spam "can only delay a spend" was wrong. | Clients fetch only failed transactions and have no cap (section 6). Devnet: vault 9 with 31 history entries, 30 of them dust transfers, closed in 3 s with no transaction fetches (`2arSzu7Q…`). |
| 13 | Parallel fetches with no retry made normal spends fail on rate-limited public RPCs. | Exponential-backoff retries on every RPC call in the check, and parallelism cut to 4. |
| 14 | The web listing used the RPC's default `finalized` commitment, so a failure from the last ~13 s was invisible. | Both clients list at `confirmed`. Devnet: a failed spend confirmed after 0.99 s (`4yZtpvb5…`), and a different request right after it was refused. |
| 15 | A real signature relanded with changed accounts does not verify, so it no longer counts. | Not fixable by a history check: whoever saw the original transaction can simply keep its signature and land nothing. Documented as limit 10 in section 7; the local ledger is the protection. |

Devnet after the upgrade (program upgraded in place, transaction `5NWuy8v5X318C4bcbihREP4Ri48fVV7pz71PVWzeMRzkngLom7AjLHHKWxuFUkyUTCoworHgPkw6LDKAdNARMNRa`):

| Step | Result |
|---|---|
| open 0 with 0.2 SOL | `4KNhAAQnemS9dTeehGfCGg2icC9sQEzN8ckg6xjt2fuJCD7G8qejvAjrF8bG6Lp6KjuewWpFXkELkEPW8tpV1p1H`, 1,395 CU |
| split 0.05 SOL to alice, change to vault 1 | `2Hp4zGtdgMXVvDf5YHDNg1bKzJ8YN7CBy14vcAENRMLCX89ejVeR739vRQuTq8MWCtarQrPqLCgjdLfPQycSBijy`, 35,735 CU. Vault 1 held exactly 0.15 SOL spendable; vault 0's rent stayed in its tombstone |
| reopen spent key 0 | refused by the client; the on-chain `open` is also refused by the program (test) |
| overdraw, tiny send to a new address | refused before signing |
| deliberately failed close of vault 3 (20,000 CU limit) | `4xK2Fkp81RbDpK5118ByZqJdShUfcJpRoDbzhfvg9aJjUQenAB4pf5nMxoBDtANvNt59LSEu7aL92QLetwJhQqRd`, `ComputationalBudgetExceeded` |
| different request for key 3, top-up of key 3 | both refused from chain history, with no ledger entry |
| identical retry of vault 3's close | `2NwYbwrDfANGAWXV68dvXBvDfxENU4gqzaew9fBrDht4sFhmku1w57rpQZbx3nnJ8Y7sWP9rppSr6bVqSPerMzxw`, succeeded |
| close vault 1 to alice | `5fuGfSQMdayggJQUDZf2gpsRwfhP6aFYp4n8PmYGFNpGSvKmkHfZonkzuBVKr7BGv1a2bwcWrRBsKm2g5DZiusL2`, 35,138 CU |

One test surprised us: a close to the Memo program *succeeded*, because this Agave version lets programs receive lamports. Clients now warn that SOL sent to a program is lost.

### Mnemonic backup, browser test and verifiable build (1 January 2027)

The first browser run found a real bug: the close failed with HTTP 429 from the public devnet RPC, because only the history check retried. Retries moved into the RPC transport, which covers every call. Resending a transaction is safe because it is the same signed bytes. Three runs in a row then passed, with closes taking up to 9 s when the RPC was limiting.

| Step | Transaction | CU (whole tx) |
|---|---|---:|
| open vault 0 with 0.02 SOL | `5LwHXcnGLRDKBDqMoacqpj7gjGtRFhe4vKS4MhU9G7ekhKRdVBrRSwLqZr5M2ptkEUhTkVq4K7YbfrWhSJwYHGqU` | 1,845 |
| send 0.005 SOL, change to vault 1 | `5eBMZAiDMw2zwA4YB4xsX6eKVZqbLJMRHKTxREtLp1JckMDLgK5usyJNgSqc3keLaSbTjXwQztuJ8gJMtoHpH7yD` | 36,033 |
| close vault 1 | `4Psf6gm7nbtXg9eskW57WpMqyPyiD3KtzwAXcs2ythAvCvReUqjaeT9KwbTPHwtXRHTS1kAYQ5RKgSmzgTViC8rr` | 35,438 |

CI also builds the program with `solana-verify` 0.6.2 in the `solanafoundation/solana-verifiable-build:4.4.2` image and fails if the result differs from the program on devnet. The first run matched: both hash to `d37212c2f697f221a9201d674ec507b6bca3cbf11d83287764dd9440114ee1d6`, so the macOS-built program already on devnet did not need a redeploy.

After the merge, the same browser test passed in CI on `main` and against the live site, https://vault.daniel.london (1,845, 36,037 and 35,442 CU; the close took 8.2 s).

### TypeScript SDK (1 January 2027)

`sdk/examples/node.ts` ran the full flow from Node:

| Step | Transaction | CU (whole tx) |
|---|---|---:|
| open vault 0 with 0.02 SOL | `4w61yGzxBAWRJ9uT8AMAg623Ka9oUuUGQ4wfY4wmUDXJpNNi71yPrGB1d1BcJpdiJ1NbNvhsqX9awT8LXT5icTUt` | 1,845 |
| send 0.005 SOL, change to vault 1 | `3RZHNgse5BPMY6opgu1D5G5ktDuqUXpjBZo6y7N9KQJAvSbkdrZoko9MCDyixFk8SvMN29yrLxZUzcA6xqd8kJ7Y` | 36,035 |
| withdraw vault 1 | `dg8oLaN2HtuXDjzDKaHBK2mkKXkDztQzvKL28FDccbdZUM3Bb3Q5A7cUaRN95ieBxUbnYmnUMZsV1qpT2UGXriZ` | 35,444 |

The browser test then passed three times in a row with the website running on the SDK. The packed tarball (106 KB) also loaded and scanned devnet from a small Vite page, in both the dev server and a production build. The program and the shared key vector did not change.

### CLI fixes (1 January 2027)

The SDK review raised problems that the CLI shared, because both clients follow the same rules. All are fixed:

- **Change vaults are reserved.** If a split was signed but its change vault could not be opened, another command could take that index. Spending it would have locked the first vault for good.
- **A damaged ledger is an error.** An unreadable ledger used to count as empty, which drops the protection it exists for.
- **The history check sees everything.** It reads inner instructions and lookup-table accounts, and refuses if the RPC does not report them.
- **One writer at a time.** A file lock stops two processes from committing one key to two requests.
- **Prefunded addresses stay usable.** An address that someone sent SOL to before it was opened counts as fresh, as the program already treats it.
- **`status` looks past gaps** in the vault indices.

Devnet run with a throwaway seed: a split of vault 0 paid by an empty wallet failed after its signature was recorded, with vault 2 as its change vault. The CLI then refused `open 2`, a split of vault 1 chose vault 3, and the same split of vault 0 with a funded payer succeeded into vault 2 (`4UVVtDGuyifPvLD8TUWtXvDgBX28ftrKoyFhgw1JBCJCqTS5FgJz3przyiU9YrLGnAaN7yKrFWpKmuGKbQbLPuTy`, `4EvTAu1RBFK43mGWSkYhFNPrdgcBDRx9V4DD9krGfCVTCwSGFVRaXQsXiXrgu8M4dF5ufMP4thTfhmzB6HcSH5mH`). With the ledger made unreadable, `close` refused. Unit tests cover the ledger parser, the history reader and prefunded addresses. The directory sync has no regression test.

### Second client review (1 January 2027)

A review of the merged SDK and CLI found four problems. Each is fixed and has a regression test, except that the CLI race is covered only by a test of the lock itself.

- **Anyone could lock a vault for 0.000005 SOL.** The earlier fix refused any failed transaction without recorded inner instructions. A transaction that calls a program that does not exist lands exactly like that, and it can list any vault. Reproduced on devnet against a throwaway vault: after `2uaMPTs966CR3yBm4WED3g9kKonYyhRWpuF7cKWYj2KJJYuHVXBhkTE4pbXBU5qMi3YHu3FPhD5KSZtyN76bYuoz`, the client refused to withdraw. No funds could be taken; the vault was unusable until the client was fixed. Such a transaction reports 0 compute units. Every program call costs compute, so 0 units means that nothing ran and no inner call exists. Clients now accept that case and still check the transaction's own instructions. Missing data with any other compute count still means refuse.
  The same attack was repeated on devnet against fixed clients. The SDK withdrew (`sKcpUzEQznA6a8APhvFWAF7UD1kb1JXtrP6BCqa4XycX8JtQCLjdJJkT2Qo6yijmS69vdLfmihFBGFiwk6LrTCk`) and the CLI split the attacked vault, while a second CLI split waited for the lock and took the next change vault.
- **A split could commit to a vault that another process was spending.** The CLI now holds its lock for the whole command. The SDK checks the change vault again just before it commits, and throws `CHANGE_VAULT_TAKEN` if another process opened it.
- **`scan()` could offer an index that a later vault's pending send had claimed.** It now picks the next index after it has seen every open vault.
- **A CLI ledger line cut short by a crash could still parse,** with the wrong change vault. A ledger that does not end in a newline is now an error.

### Third client review (1 January 2027)

A review of those fixes found four more problems, all fixed with regression tests unless noted:

- **The same lock worked with v1 transactions.** Devnet accepts the v1 transaction format, and both clients asked the RPC for version 0 at most, so one failed v1 transaction that listed a vault made its history unreadable. Reproduced with `mqrW3Rj556Wtv3rAiXgPiw9aAtuqpRRu388aM49ZKavnDWDEHKy1Bd3L8tJvxAB3WSuuT1cxp1dcTKh6bN5Xpdq`. Both clients now read v1. A future format needs a client update **before** the cluster accepts it; until then the same attack would work again.
- **The CLI did not check the chain on a retry.** A ledger entry shows what a key may sign, not what it signed. If another client of the same seed had signed something else since, a CLI retry would have added a second signature. The retry now reads history first. This order has no automated test.
- **A ledger replaced while a command ran** would have received its entry in the deleted old file. The CLI now checks that the file is still the same one before it signs.
- **Two processes sending the same request** could get `CHANGE_VAULT_TAKEN`, which says that nothing was signed, although one of them had signed. The SDK now reads the ledger again first: the same request resumes, and a different one gets `KEY_COMMITTED`.

### Fourth client review (1 January 2027)

Five more problems, all fixed. The SDK fixes have regression tests; the matching CLI changes were checked on devnet, except the fee cap.

- **Wiping the seed could redirect deposits.** The SDK copied the seed with `slice()`, which on a Node `Buffer` shares memory. A backend that cleared its seed after creating the client would have deposited into vaults of the all-zero seed, which anyone can spend. The SDK now makes a real copy.
- **SOL could be sent to a spent vault,** where nothing can move it. Both clients now refuse that recipient.
- **A failed split plus a lost ledger locked the vault.** The client chose a new change vault, so even the same request looked different. Both clients now read the signed request from the chain and resume it, and the refusal names the request. On devnet a real split was made to fail (`29kQP75PL3WYczLhFny7FuheS5PTdvM1VN9srssT7F5i6wTFH6XsYcnaG5VUNva3mqVcJ9qgY4dBPCYg5kMddMTt`) and recovered with an empty ledger (`2TwLLRqsoXUKdfKbGirTtR9CaEaZvFbuncBZotNoCb7HA28e63D1NpafSTiqJUcpmq1DHHiiwPSjGGZGjuGLm4KT`). After losing a ledger, resume such a split before spending its change vault.
- **The RPC could set any priority fee.** It is now capped at 0.001 SOL for a spend.
- **History spam could block a spend on a rate-limited RPC,** because each attempt started again. The SDK now resumes (limit 9 in section 7).

### Fifth client review (1 January 2027)

Three problems, all caused by the previous fixes:

- **A committed split could be locked by the new recipient check.** If its recipient was a vault that was spent later, the retry was refused, and the key can sign nothing else. A committed split now goes through: the amount is lost, as it was before, but the change is saved.
- **The CLI saved history results on disk.** One wrong answer from a bad RPC would have hidden a real signature for good, and the key could then have signed twice. The file is gone; the CLI retries reads for longer instead.
- **Recovery in the SDK missed high indices.** It looked only at the vaults that `scan()` walks. It now checks the vault itself and searches every index for the change vault.

### Sixth client review (1 January 2027)

Nothing that can steal, double-sign or permanently lock funds. Two findings about the CLI under history spam are **still open**, and need a fix before mainnet:

- The first `split` of a vault reads its failed transactions twice.
- An interrupted history check starts again from zero. On a weak RPC, heavy spam could keep blocking a CLI spend. A better RPC (`PQ_VAULT_RPC`) is the way around it.

### npm beta (2 January 2027)

[`@pq-vault/sdk` 0.1.0](https://www.npmjs.com/package/@pq-vault/sdk) is published, 111 KB packed. Its checksum (`ac9d8dda86916d1e591ff26ff38a10363b3a7c65`) matches the local build. Installed from npm into an empty project, it opened, sent and withdrew on devnet:

| Step | Transaction |
|---|---|
| open vault 0 with 0.005 SOL | `4Y4H2MWUaVCmDkipyRQn8mSAaj8rAPdQVkYjhn2ZsBq7R7rsEDur8YJYVjP2C1STWCzGgZbrxgQ63CxZNnrks9Xx` |
| send 0.002 SOL, change to vault 1 | `4b8p5vyd4uEoW5XVGuWKDeD729yW5531LySgKkVsM2XHk8JxDGhGcTo1orWmbY6ZQ12PseStarbhPDzegmaNTsRM` |
| withdraw vault 1 | `2VNK7BbY7KE2SnNVg77PvbJRpWeUW24fbhbiU1abuD8zkTcC1RWSZZ5vwkyqbePomjJ2QiicemTpzD34N5b1WZQJ` |

npm also gave this first release the `latest` tag, so a plain `npm install @pq-vault/sdk` installs the beta too.

## 10. Mainnet checklist

Do not skip or reorder these:

1. Independent audit of `program/`, `interface/` and `core/`, including the deterministic derivation in section 6.
2. Fresh program keypair, kept offline. Deploy with a hardware-wallet upgrade authority.
3. Run the full devnet test plan against the exact mainnet binary (verifiable build with `solana-verify`).
4. `solana program set-upgrade-authority <ID> --final`, then check that `solana program show <ID>` shows no authority.
5. Set `NEXT_PUBLIC_CLUSTER=mainnet`, `NEXT_PUBLIC_PROGRAM`, a paid `NEXT_PUBLIC_RPC`, and add that RPC host to the CSP `connect-src` in `web/vercel.json`. Set `PQ_VAULT_PROGRAM` and `PQ_VAULT_RPC` for the CLI, and update `PROGRAM_ID` in `core/src/lib.rs`.
6. Test with a small amount first.
7. Fix the two open CLI findings from the sixth client review (section 9).
8. Before and after launch, check that the clients read every transaction format the cluster accepts (section 9). Anyone can block spends from a vault with a format the clients cannot read.

What comes before and after this checklist (wallet end-to-end tests, the audit, XMSS keys, token vaults, an SDK) is on the public roadmap at https://vault.daniel.london/roadmap.

## 11. Run it yourself

```sh
git clone https://github.com/danielraban/pq-vault && cd pq-vault
cargo build-sbf --manifest-path program/Cargo.toml
cargo test
cargo build --release -p pq-vault-cli

export PQ_VAULT_PAYER=~/.config/solana/id.json     # any funded devnet keypair
./target/release/pq-vault keygen
./target/release/pq-vault open 0 0.1
./target/release/pq-vault status
./target/release/pq-vault split 0 0.02 <ADDRESS>
./target/release/pq-vault close 1 <ADDRESS>

npm ci && npm run dev -w web                        # http://localhost:3000
```

To check that the devnet program was built from this source (needs Docker and `solana-verify`):

```sh
solana-verify build --library-name pq_vault --base-image solanafoundation/solana-verifiable-build:4.4.2
solana-verify get-executable-hash target/deploy/pq_vault.so
solana-verify get-program-hash -u https://api.devnet.solana.com 4ukQLsjHRwpygSiYqSoHobE9rTC9kokimZV1Wt2ANk5s
```

## References

- Drake, Khovratovich, Kudinov, Wagner. *Hash-Based Multi-Signatures for Post-Quantum Ethereum* (DKKW25). IACR ePrint 2025/055.
- `solana-winternitz` 0.3.0: https://crates.io/crates/solana-winternitz
- Pinocchio: https://crates.io/crates/pinocchio
- LiteSVM: https://crates.io/crates/litesvm
