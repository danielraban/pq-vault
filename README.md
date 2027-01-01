<p align="center"><img src="docs/logo.webp" width="360" alt="pq-vault: post-quantum SOL vault"></p>

# Quantum Vault

A post-quantum SOL vault on Solana. Funds move only with a hash-based
Winternitz one-time signature ([`solana-winternitz`](https://crates.io/crates/solana-winternitz) 0.3,
DKKW25 target-sum WOTS over Keccak-256), verified on-chain.

- **Fast:** split 35,735 CU, close 35,138 CU, open 1,395 CU (devnet, measured). 15 KB Pinocchio program.
- **Scales:** one account per vault, no shared state, so Sealevel runs spends in parallel. Static web app, no backend.
- **Usable:** one seed derives every key; spent vaults become tombstones that can never reopen; clients refuse to let a key sign twice and find vaults from the seed alone.

Devnet program: `4ukQLsjHRwpygSiYqSoHobE9rTC9kokimZV1Wt2ANk5s` · App: https://vault.daniel.london

**Unaudited. Devnet only.** Read [docs/WRITEUP.md](docs/WRITEUP.md) for the design, measurements,
security limits and the mainnet checklist.

## Layout

| Path | What |
|---|---|
| `program/` | On-chain program (Pinocchio) and LiteSVM tests |
| `interface/` | Instruction tags, PDA seeds, signed digests, shared by program and clients |
| `core/` | Key derivation, signing, instruction data; native and WASM |
| `cli/` | `pq-vault` command line client |
| `sdk/` | TypeScript SDK for browsers and Node, [`@pq-vault/sdk`](https://www.npmjs.com/package/@pq-vault/sdk) (beta) |
| `web/` | Next.js static app for vault.daniel.london |

## TypeScript SDK

[`@pq-vault/sdk`](sdk/README.md) opens, sends from and withdraws vaults in browsers and Node 20.18 or later.
The website runs on it. It is an unaudited, devnet-only beta on [npm](https://www.npmjs.com/package/@pq-vault/sdk):

```sh
npm install @pq-vault/sdk@beta @solana/kit
```

```ts
import { createVaultClient } from "@pq-vault/sdk";
import { fileLedger, keypairPayer } from "@pq-vault/sdk/node";

const payer = await keypairPayer(keypairBytes); // pays fees and deposits
const vaults = await createVaultClient({ seed, ledger: fileLedger("./ledger") });

const { next: index } = await vaults.scan();
await vaults.open({ index, payer, lamports: 20_000_000n });
const { change } = await vaults.send({ index, to, lamports: 5_000_000n, payer });
await vaults.withdraw({ index: change, to, payer });
```

A vault key may sign one request, ever. The client enforces this with the ledger, so keep the ledger as
carefully as the seed. The [SDK README](sdk/README.md) has the browser setup, the API, the error codes and
how to write your own ledger. The same text is at https://vault.daniel.london/sdk.

## Build and test

```sh
cargo build-sbf --manifest-path program/Cargo.toml
cargo test
npm ci                       # sdk/ and web/ are npm workspaces
npm test --workspaces
npm run build -w web
```

`npm run e2e` in `web/` (after `npm run build`) drives the real app in Chromium on
devnet: open, send, withdraw, restore. It needs `npx playwright install chromium`
and a funded devnet keypair in `E2E_PAYER` or `.keys/ci-payer.json`.

Rebuild the signer after changing `core/` or `interface/`: `npm run wasm -w sdk`
(needs `wasm32-unknown-unknown` and `wasm-bindgen-cli` 0.2.131).

## CLI

```sh
cargo build --release -p pq-vault-cli
export PQ_VAULT_PAYER=path/to/devnet-keypair.json
./target/release/pq-vault keygen
./target/release/pq-vault backup            # print the seed as 24 words; restore reads them from stdin
./target/release/pq-vault open 0 0.1
./target/release/pq-vault split 0 0.02 <ADDRESS>
./target/release/pq-vault status
./target/release/pq-vault close 1 <ADDRESS>
```

`split` empties the vault and moves the rest to a new one. If it fails partway, run the same `split` again:
its new vault stays reserved until then, and the CLI refuses to open or spend it. The CLI keeps its ledger in
`~/.pq-vault` and stops if it cannot read it. The CLI, the website and the SDK do not share a ledger, so do not
spend from one seed with more than one of them.

## License

MIT
