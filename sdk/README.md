# @pq-vault/sdk

> **Unaudited beta. Devnet only.** Do not use it with real funds. The API and the key format may change before 1.0.

Hold SOL in vaults that move only on a hash-based (Winternitz) one-time signature, so a quantum computer that breaks Ed25519 cannot spend them. This is the client behind [vault.daniel.london](https://vault.daniel.london). The design and its limits are in the [writeup](https://github.com/danielraban/pq-vault/blob/main/docs/WRITEUP.md).

Works in browsers and in Node 20.18 or later. ESM only.

```sh
npm install @pq-vault/sdk@beta @solana/kit
```

## Node

```ts
import { createVaultClient, newSeed } from "@pq-vault/sdk";
import { fileLedger, keypairPayer } from "@pq-vault/sdk/node";

const payer = await keypairPayer(keypairBytes); // 64 bytes; pays fees and deposits
const vaults = await createVaultClient({ seed, ledger: fileLedger("./ledger") });

const { next: index } = await vaults.scan();
await vaults.open({ index, payer, lamports: 20_000_000n });
const { change } = await vaults.send({ index, to, lamports: 5_000_000n, payer });
await vaults.withdraw({ index: change, to, payer });
```

[`examples/node.ts`](https://github.com/danielraban/pq-vault/blob/main/sdk/examples/node.ts) is a complete script.

## Browser

```ts
import { createVaultClient, localStorageLedger, walletPayer } from "@pq-vault/sdk";

const vaults = await createVaultClient({ seed, ledger: localStorageLedger() });
const payer = walletPayer(wallet, account); // a connected Wallet Standard wallet
const { open, next } = await vaults.scan();
```

The signer is WebAssembly, so a Content Security Policy needs `'wasm-unsafe-eval'` in `script-src`, and your RPC host in `connect-src`. `localStorageLedger` needs HTTPS or localhost.

## The one rule

**A vault key may sign one request, ever.** Two different signatures from one key let anyone spend that vault. The client enforces this for you, as long as you keep two things:

- **The seed.** It controls every vault. Show users `seedToWords(seed)` once and encrypt the seed wherever you store it. The words are not a Phantom or Solflare phrase.
- **The ledger.** It records the one request each key may sign, before signing. Every process, server or tab that uses a seed must share one ledger. Never delete it, and never restore an old copy over it.

What follows from the rule:

- After a failed or unconfirmed spend, only the **same** request can be sent again. Call `send` or `withdraw` with the same arguments, or `retry({ index, payer })`. Anything else throws `KEY_COMMITTED`.
- `send` spends the whole vault. The rest moves to a new vault, whose index is returned as `change`.
- A pending send reserves its change vault. Until you retry that send, `open` and spends from that vault throw `CHANGE_VAULT_RESERVED`.
- `open` signs nothing with a vault key, so the rule does not cover it. Pass `index`, and repeat with the same `index` if a call fails: a vault opens only once, so you cannot deposit twice. Without `index`, every call opens another vault.
- The `pq-vault` CLI keeps its own ledger in another format. Do not spend from one seed with both.
- If the recipient of a pending send is a vault that was spent since, a retry still goes through. The amount is lost, but the change is saved.
- Do not deposit into a vault that has a `pending` request.

## API

`createVaultClient({ seed, ledger, rpcUrl?, rpc?, programId?, chain? })` defaults to public devnet, which is rate limited. All amounts are `bigint` lamports.

| Method | What it does |
|---|---|
| `scan()` | Open vaults with balance and `pending` request, and the `next` fresh index |
| `open({ payer, lamports, index? })` | Open the next vault and deposit; returns its `index` |
| `send({ index, to, lamports, payer })` | Send; the rest goes to vault `change` |
| `withdraw({ index, to, payer })` | Send everything |
| `pending(index)` | The request the key is committed to, if any |
| `retry({ index, payer })` | Send the pending request again, unchanged. Also works after a lost ledger, if the request failed on-chain |
| `address(index)` | Vault address |

Calls that send a transaction also return `signature`, `computeUnits` and `ms`. They run one at a time per client. Two clients that open or send at the same moment can pick the same new vault; one transaction then fails, and you can retry it.

Each transaction pays the recent median priority fee, capped at 0.001 SOL for a spend.

Seed helpers: `newSeed()`, `seedToWords(seed)`, `parseBackup(text)`. Call `await loadSigner()` before the last two.

### Errors

Checks and failed transactions throw a `VaultError` with a `code`. RPC, wallet and ledger errors pass through unchanged.

| Code | Meaning |
|---|---|
| `KEY_COMMITTED` | The key already has a different request. Do not work around this |
| `HISTORY_UNREADABLE` | The RPC cannot show what the key signed, so the client will not sign |
| `TRANSACTION_FAILED`, `NOT_CONFIRMED` | Make the same call again, with the same `index` for `open`. `VAULT_SPENT` or `VAULT_ALREADY_OPEN` on the second try means the first one landed |
| `VAULT_ALREADY_OPEN`, `INVALID_INDEX` | `open` got an index that is not the next one |
| `CHANGE_VAULT_RESERVED` | Retry the pending send named in the message first |
| `CHANGE_VAULT_TAKEN` | Another process opened the change vault first. Nothing was signed; send again |
| `VAULT_SPENT`, `VAULT_NOT_OPEN`, `CHANGE_VAULT_SPENT` | The vault cannot make this spend |
| `INVALID_AMOUNT`, `INSUFFICIENT_FUNDS`, `BELOW_RENT_MINIMUM` | Change the amount |
| `INVALID_RECIPIENT`, `RECIPIENT_IS_PROGRAM` | Change the recipient |
| `NOTHING_PENDING`, `NO_FRESH_KEY` | Nothing to retry; no unused key left below index 10,000 |

### Your own ledger

Implement `Ledger` to use a database:

```ts
const ledger: Ledger = {
  async get(vault) { /* the record, or undefined; throw if it cannot be read */ },
  async putIfAbsent(vault, record) { /* insert if absent, then return the stored record */ },
};
```

`putIfAbsent` must be one atomic step, such as `INSERT … ON CONFLICT DO NOTHING` followed by a read from the primary, and durable before it resolves. `parseRecord` checks a record that you stored as JSON.

## Raw builders

`@pq-vault/sdk/unsafe` exports `openIx`, `splitIx`, `closeIx`, `requestDigest`, `signedOnChain` and `vaultAddress` for custom transactions. `splitIx` and `closeIx` sign immediately, with **no ledger and no history check**. If another program only forwards a signature and fails before it calls the vault program, no history check can see that signature. A mistake here can lose a user's funds. Read the comment at the top of that module before you use it.

## License

MIT
