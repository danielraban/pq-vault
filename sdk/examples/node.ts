// Open a vault, send from it and withdraw the rest, on devnet.
//
//   PAYER=path/to/devnet-keypair.json node examples/node.ts
//
// PAYER may also hold the keypair JSON itself. Each run uses a new seed and
// locks about 0.0024 devnet SOL in two spent vaults.
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createVaultClient, newSeed, seedToWords, type Sent } from "@pq-vault/sdk";
import { fileLedger, keypairPayer } from "@pq-vault/sdk/node";

const source = process.env.PAYER;
if (!source) throw new Error("set PAYER to a funded devnet keypair");
const json = source.trim().startsWith("[") ? source : await readFile(source, "utf8");
const payer = await keypairPayer(Uint8Array.from(JSON.parse(json)));

// A real app keeps both: the seed controls the funds, and the ledger stops a
// key from signing twice. A temporary folder is fine only for a demo.
const seed = newSeed();
const ledger = fileLedger(await mkdtemp(join(tmpdir(), "pq-vault-")));
const vaults = await createVaultClient({ seed, ledger });
// Printed so the devnet SOL is recoverable if a run stops halfway.
console.log("demo seed:", seedToWords(seed));

const log = (what: string, s: Sent) => console.log(`${what}: ${s.signature} ${s.computeUnits} CU ${s.ms} ms`);

const { next } = await vaults.scan();
const opened = await vaults.open({ index: next, payer, lamports: 20_000_000n });
log(`open vault ${opened.index}`, opened);

const sent = await vaults.send({ index: opened.index, to: payer.address, lamports: 5_000_000n, payer });
log(`send, change to vault ${sent.change}`, sent);

const { open } = await vaults.scan();
if (open.length !== 1 || open[0].lamports !== 15_000_000n) throw new Error("expected one vault with 0.015 SOL");

log(`withdraw vault ${sent.change}`, await vaults.withdraw({ index: sent.change, to: payer.address, payer }));

const after = await vaults.scan();
if (after.open.length !== 0 || after.next !== 2) throw new Error("expected no open vaults and next key 2");
console.log("done");
