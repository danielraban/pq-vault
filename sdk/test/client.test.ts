// The one-signature rule, tested against a small in-memory chain that runs
// the program's open, split and close on real transactions.
import { mkdtemp, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  getBase58Decoder,
  getBase64Decoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
  type Instruction,
  type Signature,
} from "@solana/kit";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { createVaultClient, DEVNET, localStorageLedger, parseRecord, seedToWords, type Ledger, type Payer, type SpendRecord, type VaultRpc } from "../src/index.js";
import { fileLedger } from "../src/node.js";
import { closeIx, vaultAddress } from "../src/unsafe.js";

const PROGRAM = DEVNET.programId;
const SYSTEM = "11111111111111111111111111111111" as Address;
const RENT = 1_000n;
const seed = new Uint8Array(32).fill(7);
const SOL = 1_000_000_000n;

type Account = { owner: Address; data: Uint8Array; lamports: bigint; executable: boolean };

class Chain {
  accounts = new Map<Address, Account>();
  txs: { signature: Signature; wire: string; err: unknown; keys: Address[] }[] = [];
  /** Called with each transaction; return an error to make it land and fail. */
  fail: (data: Uint8Array[]) => unknown = () => null;
  historyReadable = true;
  /** Runs before the history of a vault is listed. */
  onHistory: () => Promise<void> = async () => {};
  costReadable = true;
  /** Every history read, and how many more may succeed. */
  reads: Signature[] = [];
  readsLeft = Infinity;
  medianFee = 0n;
  meta: object = { innerInstructions: [], loadedAddresses: { writable: [], readonly: [] } };

  get(a: Address) {
    const found = this.accounts.get(a);
    if (found) return found;
    const fresh = { owner: SYSTEM, data: new Uint8Array(), lamports: 0n, executable: false };
    this.accounts.set(a, fresh);
    return fresh;
  }

  /** Program instruction data of every transaction that reached the chain. */
  spends() {
    return this.txs.flatMap((t) => decode(t.wire).filter((ix) => ix.program === PROGRAM && ix.data[0] !== 0));
  }

  land(wire: string): Signature {
    const ixs = decode(wire);
    const signature = `sig${this.txs.length}` as Signature;
    const err = this.fail(ixs.map((ix) => ix.data)) ?? null;
    this.txs.push({ signature, wire, err, keys: ixs.flatMap((ix) => ix.accounts) });
    if (err) return signature;
    for (const { program, data, accounts } of ixs) {
      const view = new DataView(data.buffer, data.byteOffset);
      if (program === SYSTEM) this.get(accounts[1]).lamports += view.getBigUint64(4, true);
      if (program !== PROGRAM) continue;
      if (data[0] === 0) {
        this.accounts.set(accounts[1], { owner: PROGRAM, data: data.slice(2), lamports: [this.get(accounts[1]).lamports, RENT].reduce((a, b) => (a > b ? a : b)), executable: false });
        continue;
      }
      const vault = this.get(accounts[0]);
      const total = vault.lamports - RENT;
      const amount = data[0] === 1 ? view.getBigUint64(1, true) : total;
      this.get(accounts[1]).lamports += amount;
      if (data[0] === 1) this.get(accounts[2]).lamports += total - amount;
      vault.lamports = RENT;
      vault.data = new Uint8Array(41);
    }
    return signature;
  }

  rpc(): VaultRpc {
    const api = {
      getMinimumBalanceForRentExemption: () => RENT,
      getMultipleAccounts: (addrs: Address[]) => ({
        value: addrs.map((a) => {
          const x = this.accounts.get(a);
          return x ? { ...x, data: [getBase64Decoder().decode(x.data), "base64"] } : null;
        }),
      }),
      getSignaturesForAddress: async (a: Address) => {
        await this.onHistory();
        if (!this.historyReadable) throw new Error("HTTP 429");
        return this.txs.filter((t) => t.keys.includes(a)).reverse();
      },
      getTransaction: (s: Signature, { maxSupportedTransactionVersion: max }: { maxSupportedTransactionVersion: number }) => {
        const t = this.txs.find((t) => t.signature === s);
        if (!this.costReadable || this.readsLeft-- <= 0) throw new Error("HTTP 429");
        this.reads.push(s);
        if (t && Number(messageOf(t.wire).version) > max) throw new Error("Transaction version is not supported by the requesting client");
        return t && { transaction: [t.wire, "base64"], meta: { computeUnitsConsumed: 1n, ...this.meta } };
      },
      getLatestBlockhash: () => ({ value: { blockhash: SYSTEM, lastValidBlockHeight: 1n } }),
      getRecentPrioritizationFees: () => [{ prioritizationFee: this.medianFee }],
      sendTransaction: (wire: string) => this.land(wire),
      getSignatureStatuses: ([s]: Signature[]) => ({ value: [{ err: this.txs.find((t) => t.signature === s)!.err, confirmationStatus: "confirmed" }] }),
    };
    const wrap = (f: (...a: never[]) => unknown) => (...a: never[]) => ({ send: async () => f(...a) });
    return Object.fromEntries(Object.entries(api).map(([k, f]) => [k, wrap(f as never)])) as unknown as VaultRpc;
  }
}

const messageOf = (wire: string) =>
  getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(getBase64Encoder().encode(wire)).messageBytes);

/** A v1 transaction with one instruction, as base64. */
const v1Wire = (ix: Instruction) =>
  getBase64EncodedWireTransaction(
    compileTransaction(
      pipe(
        createTransactionMessage({ version: 1 }),
        (m) => setTransactionMessageFeePayer(payer.address, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: SYSTEM as string as Blockhash, lastValidBlockHeight: 1n }, m),
        (m) => appendTransactionMessageInstructions([ix], m),
      ),
    ),
  );

function decodeMessage(wire: string) {
  const msg = messageOf(wire);
  if (!("instructions" in msg)) throw new Error("unexpected message version");
  return msg;
}

function decode(wire: string) {
  const msg = decodeMessage(wire);
  return msg.instructions.map((ix) => ({
    program: msg.staticAccounts[ix.programAddressIndex],
    accounts: (ix.accountIndices ?? []).map((i) => msg.staticAccounts[i]),
    data: new Uint8Array(ix.data ?? []),
  }));
}

/** Only for tests: a real ledger must be durable. */
function memoryLedger() {
  const map = new Map<Address, SpendRecord>();
  return {
    map,
    get: async (v: Address) => map.get(v),
    putIfAbsent: async (v: Address, r: SpendRecord) => map.get(v) ?? (map.set(v, r), r),
  };
}

let chain: Chain;
let payer: Payer;
let signed: Uint8Array[];
let alice: Address;
let bob: Address;

beforeEach(async () => {
  chain = new Chain();
  signed = [];
  const a = (await generateKeyPairSigner()).address;
  payer = { address: a, signTransaction: async (tx) => (signed.push(tx), tx) };
  alice = (await generateKeyPairSigner()).address;
  bob = (await generateKeyPairSigner()).address;
});

const client = (ledger: Ledger = memoryLedger()) => createVaultClient({ seed, ledger, rpc: chain.rpc() });
const code = (c: string) => expect.objectContaining({ name: "VaultError", code: c });
/** Make every spend (not an open) land and fail, which reveals its signature. */
const failSpends = (data: Uint8Array[]) => (data.some((d) => d.length > 800) ? { InstructionError: [2, "ProgramFailedToComplete"] } : null);

describe("flow", () => {
  test("open, send, withdraw", async () => {
    const c = await client();
    expect(await c.open({ payer, lamports: 5n * SOL })).toMatchObject({ index: 0 });
    expect(await c.send({ index: 0, to: alice, lamports: 2n * SOL, payer })).toMatchObject({ change: 1 });
    expect(chain.get(alice).lamports).toBe(2n * SOL);
    expect(await c.scan()).toMatchObject({ open: [{ index: 1, lamports: 3n * SOL }], next: 2 });
    await c.withdraw({ index: 1, to: bob, payer });
    expect(chain.get(bob).lamports).toBe(3n * SOL);
    expect(await c.scan()).toEqual({ open: [], next: 2 });
    await expect(c.withdraw({ index: 1, to: bob, payer })).rejects.toEqual(code("VAULT_SPENT"));
  });

  test("parallel opens and sends never share a key", async () => {
    const c = await client();
    const opened = await Promise.all([1, 2, 3].map(() => c.open({ payer, lamports: SOL })));
    expect(opened.map((o) => o.index)).toEqual([0, 1, 2]);
    const sent = await Promise.all([0, 1].map((index) => c.send({ index, to: alice, lamports: 5000n, payer })));
    expect(sent.map((s) => s.change)).toEqual([3, 4]);
  });

  test("a prefunded change address still opens", async () => {
    const ledger = memoryLedger();
    const c = await client(ledger);
    await c.open({ payer, lamports: SOL });
    ledger.map.set(c.address(0), { op: "split", lamports: "5000", to: alice, refund: 1 });
    chain.get(c.address(1)).lamports = 1n;
    await c.retry({ index: 0, payer });
    expect(chain.get(alice).lamports).toBe(5000n);
  });
});

describe("indices", () => {
  const landOnlyOpens = (data: Uint8Array[]) => (data.some((d) => d.length === 43) ? null : "rejected");

  test("a pending send keeps its change index, before and after it opens", async () => {
    const ledger = memoryLedger();
    const c = await client(ledger);
    await c.open({ payer, lamports: SOL });
    await c.open({ payer, lamports: SOL });
    const reject = { ...payer, signTransaction: async () => Promise.reject(new Error("user rejected")) };
    await expect(c.send({ index: 0, to: alice, lamports: 5000n, payer: reject })).rejects.toThrow("user rejected");

    expect(await c.pending(0)).toMatchObject({ refund: 2 });
    await expect(c.open({ index: 2, payer, lamports: 1n })).rejects.toEqual(code("CHANGE_VAULT_RESERVED"));
    expect(await c.send({ index: 1, to: bob, lamports: 5000n, payer })).toMatchObject({ change: 3 });
    // Index 2 is an unopened gap; a device without the ledger still sees vault 3.
    expect((await (await client()).scan()).open.map((v) => v.index)).toEqual([0, 3]);

    chain.fail = landOnlyOpens;
    await expect(c.retry({ index: 0, payer })).rejects.toEqual(code("TRANSACTION_FAILED"));
    chain.fail = () => null;
    chain.get(c.address(2)).lamports += SOL;
    await expect(c.withdraw({ index: 2, to: bob, payer })).rejects.toEqual(code("CHANGE_VAULT_RESERVED"));
    await c.retry({ index: 0, payer });
    await c.withdraw({ index: 2, to: bob, payer });
    expect(await c.scan()).toMatchObject({ open: [{ index: 3 }], next: 4 });
  });

  test("a later vault's pending send keeps an earlier index", async () => {
    const ledger = memoryLedger();
    const c = await client(ledger);
    for (let i = 0; i < 3; i++) await c.open({ payer, lamports: SOL });
    chain.accounts.delete(c.address(1)); // a gap, as the CLI can leave
    ledger.map.set(c.address(2), { op: "split", lamports: "5000", to: alice, refund: 1 });
    expect((await c.scan()).next).toBe(3);
    await expect(c.open({ index: 1, payer, lamports: SOL })).rejects.toEqual(code("CHANGE_VAULT_RESERVED"));
  });

  test("a change vault opened by another process is not committed to", async () => {
    const ledger = memoryLedger();
    const c = await client(ledger);
    await c.open({ payer, lamports: SOL });
    const other = await client(ledger);
    // The other process opens vault 1 while this one reads history.
    chain.onHistory = async () => {
      chain.onHistory = async () => {};
      await other.open({ payer, lamports: SOL });
      signed.length = 0;
    };
    const request = { index: 0, to: alice, lamports: 5000n, payer };
    await expect(c.send(request)).rejects.toEqual(code("CHANGE_VAULT_TAKEN"));
    expect(signed).toEqual([]);
    expect(ledger.map.size).toBe(0);
    expect(await c.send(request)).toMatchObject({ change: 2 });
  });

  test("the same send from two processes resumes, a different one is refused", async () => {
    const reject = { ...payer, signTransaction: async () => Promise.reject(new Error("closed tab")) };
    for (const lamports of [5000n, 6000n]) {
      const ledger = memoryLedger();
      const c = await client(ledger);
      const { index } = await c.open({ payer, lamports: SOL });
      const other = await client(ledger);
      // The other process commits, opens the change vault, then stops.
      chain.onHistory = async () => {
        chain.onHistory = async () => {};
        let calls = 0;
        const once = { ...payer, signTransaction: (tx: Uint8Array) => (calls++ ? reject : payer).signTransaction(tx, DEVNET.chain) };
        await expect(other.send({ index, to: alice, lamports: 5000n, payer: once })).rejects.toThrow("closed tab");
      };
      const mine = c.send({ index, to: alice, lamports, payer });
      if (lamports === 5000n) expect(await mine).toMatchObject({ change: index + 1 });
      else await expect(mine).rejects.toEqual(code("KEY_COMMITTED"));
    }
  });

  test("SOL sent to the next address before it opens is not stranded", async () => {
    const c = await client();
    chain.get(c.address(0)).lamports = SOL;
    expect(await c.scan()).toEqual({ open: [], next: 0 });
    await c.open({ payer, lamports: 0n });
    expect(await c.scan()).toMatchObject({ open: [{ index: 0, lamports: SOL - RENT }], next: 1 });
  });

  test("repeating an open with its index cannot deposit twice", async () => {
    const c = await client();
    await c.open({ index: 0, payer, lamports: SOL });
    signed.length = 0;
    await expect(c.open({ index: 0, payer, lamports: SOL })).rejects.toEqual(code("VAULT_ALREADY_OPEN"));
    await expect(c.open({ index: 5, payer, lamports: SOL })).rejects.toEqual(code("INVALID_INDEX"));
    await c.withdraw({ index: 0, to: alice, payer });
    await expect(c.open({ index: 0, payer, lamports: SOL })).rejects.toEqual(code("VAULT_SPENT"));
    expect(signed).toHaveLength(1);
  });

  test("a landed transaction succeeds even if its cost cannot be read", async () => {
    const c = await client();
    chain.costReadable = false;
    expect(await c.open({ payer, lamports: SOL })).toMatchObject({ index: 0, computeUnits: null });
  });
});

test("a string is never accepted as a seed", async () => {
  const text = "correct horse battery staple abcd".slice(0, 32) as unknown as Uint8Array;
  await expect(createVaultClient({ seed: text, ledger: memoryLedger(), rpc: chain.rpc() })).rejects.toThrow(TypeError);
  expect(() => seedToWords(text)).toThrow(TypeError);
  expect(() => vaultAddress(text, 0)).toThrow(TypeError);
});

test("wiping the caller's seed does not change the client", async () => {
  const mine = Buffer.from(seed);
  const c = await createVaultClient({ seed: mine, ledger: memoryLedger(), rpc: chain.rpc() });
  const before = c.address(0);
  mine.fill(0);
  expect(c.address(0)).toBe(before);
});

test("the RPC cannot set an unlimited priority fee", async () => {
  const c = await client();
  const price = () => new DataView(decode(chain.txs.at(-1)!.wire)[1].data.buffer).getBigUint64(1, true);
  chain.medianFee = 7n;
  await c.open({ payer, lamports: SOL });
  expect(price()).toBe(7n);
  chain.medianFee = 10n ** 12n;
  await c.withdraw({ index: 0, to: alice, payer });
  expect(price()).toBe(25_000_000n);
});

describe("one signature per key", () => {
  test("a failed send is recovered from the chain when the ledger is lost", async () => {
    const c = await client();
    await c.open({ payer, lamports: SOL });
    const request = { index: 0, to: alice, lamports: 5000n, payer };
    chain.fail = failSpends;
    await expect(c.send(request)).rejects.toEqual(code("TRANSACTION_FAILED"));
    chain.fail = () => null;

    const restored = await client();
    await expect(restored.withdraw({ index: 0, to: alice, payer })).rejects.toThrow(`send 0.000005 SOL to ${alice}`);
    await expect(restored.send({ ...request, lamports: 5001n })).rejects.toEqual(code("KEY_COMMITTED"));
    await expect(restored.retry({ index: 1, payer })).rejects.toEqual(code("NOTHING_PENDING"));
    chain.fail = failSpends;
    await expect(restored.send(request)).rejects.toEqual(code("TRANSACTION_FAILED"));
    chain.fail = () => null;
    await (await client()).retry({ index: 0, payer });
    expect(chain.get(alice).lamports).toBe(5000n);
    const spends = chain.spends();
    expect(spends).toHaveLength(3);
    expect(new Set(spends.map((s) => s.data.toString())).size).toBe(1);
  });

  test("recovery finds vaults beyond the scanned range", async () => {
    const ledger = memoryLedger();
    const c = await client(ledger);
    for (const i of [200, 201]) chain.accounts.set(c.address(i), { owner: PROGRAM, data: new Uint8Array(41).fill(1), lamports: SOL, executable: false });
    ledger.map.set(c.address(200), { op: "split", lamports: "5000", to: alice, refund: 201 });
    chain.fail = failSpends;
    await expect(c.retry({ index: 200, payer })).rejects.toEqual(code("TRANSACTION_FAILED"));
    await expect((await client()).retry({ index: 200, payer })).rejects.toEqual(code("TRANSACTION_FAILED"));
    chain.fail = () => null;
    expect(await (await client()).send({ index: 200, to: alice, lamports: 5000n, payer })).toMatchObject({ change: 201 });
  });

  test("a committed send to a vault that was spent since still saves the change", async () => {
    for (const keepLedger of [true, false]) {
      const ledger = memoryLedger();
      const c = await client(ledger);
      const { index } = await c.open({ payer, lamports: SOL });
      const { index: target } = await c.open({ payer, lamports: SOL });
      const to = c.address(target);
      chain.fail = failSpends;
      await expect(c.send({ index, to, lamports: 5000n, payer })).rejects.toEqual(code("TRANSACTION_FAILED"));
      chain.fail = () => null;
      await c.withdraw({ index: target, to: bob, payer });
      await (keepLedger ? c : await client()).retry({ index, payer });
      const { open } = await c.scan();
      expect(open.at(-1)).toMatchObject({ lamports: SOL - 5000n });
    }
  });

  test("history spam only delays: an interrupted check resumes", async () => {
    const c = await client();
    await c.open({ payer, lamports: SOL });
    for (let i = 0; i < 10; i++) chain.txs.push({ signature: `spam${i}` as Signature, wire: chain.txs[0].wire, err: "failed", keys: [c.address(0)] });
    chain.reads = [];
    chain.readsLeft = 6;
    await expect(c.withdraw({ index: 0, to: alice, payer })).rejects.toThrow("429");
    chain.readsLeft = Infinity;
    await c.withdraw({ index: 0, to: alice, payer });
    const spam = chain.reads.filter((s) => s.startsWith("spam"));
    expect(spam).toHaveLength(10);
  });

  test("the ledger blocks a different request before the payer is asked", async () => {
    const ledger = memoryLedger();
    const c = await client(ledger);
    await c.open({ payer, lamports: SOL });
    ledger.map.set(c.address(0), { op: "close", to: alice });
    signed.length = 0;
    await expect(c.withdraw({ index: 0, to: bob, payer })).rejects.toEqual(code("KEY_COMMITTED"));
    await expect(c.send({ index: 0, to: alice, lamports: 5n, payer })).rejects.toEqual(code("KEY_COMMITTED"));
    expect(signed).toEqual([]);
  });

  test("chain history blocks a different request when the ledger is lost", async () => {
    const c = await client();
    await c.open({ payer, lamports: SOL });
    chain.fail = failSpends;
    await expect(c.withdraw({ index: 0, to: alice, payer })).rejects.toEqual(code("TRANSACTION_FAILED"));
    chain.fail = () => null;

    signed.length = 0;
    const ledger = memoryLedger();
    const restored = await client(ledger);
    await expect(restored.withdraw({ index: 0, to: bob, payer })).rejects.toEqual(code("KEY_COMMITTED"));
    expect(signed).toEqual([]);
    expect(ledger.map.size).toBe(0);
    await restored.withdraw({ index: 0, to: alice, payer });
    expect(chain.get(alice).lamports).toBe(SOL);
  });

  test("history sees spends in inner instructions and lookup tables", async () => {
    const c = await client();
    await c.open({ payer, lamports: SOL });
    const vault = c.address(0);
    const close = closeIx(seed, 0, alice);
    // A transaction whose own instructions show nothing but the vault account.
    chain.txs.push({ signature: "outer" as Signature, wire: chain.txs[0].wire, err: "failed", keys: [vault] });
    const known = decodeMessage(chain.txs[0].wire).staticAccounts;
    const at = (a: Address) => known.indexOf(a);
    const call = { programIdIndex: at(PROGRAM), accounts: [at(vault), known.length], data: getBase58Decoder().decode(close.data!) };
    const innerInstructions = [{ index: 0, instructions: [call] }];

    chain.meta = { innerInstructions, loadedAddresses: { writable: [alice], readonly: [] } };
    await expect(c.withdraw({ index: 0, to: bob, payer })).rejects.toEqual(code("KEY_COMMITTED"));
    // The account cannot be resolved, or nothing was recorded: refuse.
    chain.meta = { innerInstructions };
    await expect((await client()).withdraw({ index: 0, to: bob, payer })).rejects.toEqual(code("HISTORY_UNREADABLE"));
    chain.meta = { innerInstructions: null };
    await expect((await client()).withdraw({ index: 0, to: bob, payer })).rejects.toEqual(code("HISTORY_UNREADABLE"));
  });

  test("a transaction that never ran cannot lock a vault, but its signature counts", async () => {
    const c = await client();
    await c.open({ payer, lamports: SOL });
    const vault = c.address(0);
    // What devnet returns for a call to a program that does not exist.
    const neverRan = { innerInstructions: null, computeUnitsConsumed: 0n, loadedAddresses: { writable: [], readonly: [] } };
    chain.txs.push({ signature: "spam" as Signature, wire: chain.txs[0].wire, err: "ProgramAccountNotFound", keys: [vault] });
    chain.fail = failSpends;
    chain.meta = neverRan;
    await expect(c.withdraw({ index: 0, to: alice, payer })).rejects.toEqual(code("TRANSACTION_FAILED"));
    chain.fail = () => null;
    const restored = await client();
    await expect(restored.withdraw({ index: 0, to: bob, payer })).rejects.toEqual(code("KEY_COMMITTED"));
    await restored.withdraw({ index: 0, to: alice, payer });
    expect(chain.get(alice).lamports).toBe(SOL);
  });

  test("v1 transactions are read: spam cannot lock a vault, a real spend counts", async () => {
    const c = await client();
    await c.open({ payer, lamports: SOL });
    const keys = [c.address(0)];
    const spam = { programAddress: bob, accounts: [{ address: keys[0], role: 1 }], data: new Uint8Array([1]) };
    chain.txs.push({ signature: "v1spam" as Signature, wire: v1Wire(spam), err: "failed", keys });
    chain.txs.push({ signature: "v1spend" as Signature, wire: v1Wire(closeIx(seed, 0, alice)), err: "failed", keys });
    await expect(c.withdraw({ index: 0, to: bob, payer })).rejects.toEqual(code("KEY_COMMITTED"));
    await c.withdraw({ index: 0, to: alice, payer });
    expect(chain.get(alice).lamports).toBe(SOL);
  });

  test("unreadable history refuses, and commits nothing", async () => {
    const ledger = memoryLedger();
    const c = await client(ledger);
    await c.open({ payer, lamports: SOL });
    signed.length = 0;
    chain.historyReadable = false;
    await expect(c.withdraw({ index: 0, to: alice, payer })).rejects.toThrow("429");
    expect(signed).toEqual([]);
    expect(ledger.map.size).toBe(0);
  });

  test("the ledger is written before signing; a failed write signs nothing", async () => {
    const ledger = memoryLedger();
    const c = await client(ledger);
    await c.open({ payer, lamports: SOL });
    const seen: number[] = [];
    const watching = { ...payer, signTransaction: async (tx: Uint8Array) => (seen.push(ledger.map.size), tx) };
    await c.withdraw({ index: 0, to: alice, payer: watching });
    expect(seen).toEqual([1]);

    await c.open({ payer, lamports: SOL });
    signed.length = 0;
    const full = await client({ ...ledger, putIfAbsent: async () => Promise.reject(new Error("disk full")) });
    await expect(full.withdraw({ index: 1, to: alice, payer })).rejects.toThrow("disk full");
    expect(signed).toEqual([]);
  });

  test("losing the race for the ledger refuses", async () => {
    const ledger = memoryLedger();
    const c = await client({ ...ledger, putIfAbsent: async () => ({ op: "close", to: bob }) });
    await c.open({ payer, lamports: SOL });
    signed.length = 0;
    await expect(c.withdraw({ index: 0, to: alice, payer })).rejects.toEqual(code("KEY_COMMITTED"));
    expect(signed).toEqual([]);
  });

  test("retry and a repeated send reuse the change vault and the exact signature", async () => {
    const c = await client();
    await c.open({ payer, lamports: SOL });
    const request = { index: 0, to: alice, lamports: 5000n, payer };
    chain.fail = failSpends;
    await expect(c.send(request)).rejects.toEqual(code("TRANSACTION_FAILED"));
    await expect(c.retry({ index: 0, payer })).rejects.toEqual(code("TRANSACTION_FAILED"));
    expect(await c.pending(0)).toEqual({ op: "split", lamports: "5000", to: alice, refund: 1 });
    await expect(c.send({ ...request, lamports: 5001n })).rejects.toEqual(code("KEY_COMMITTED"));
    chain.fail = () => null;
    expect(await c.send(request)).toMatchObject({ change: 1 });
    const spends = chain.spends();
    expect(spends).toHaveLength(3);
    expect(spends[1]).toEqual(spends[0]);
    expect(spends[2]).toEqual(spends[0]);
  });
});

test("requests the program would reject are never committed", async () => {
  const ledger = memoryLedger();
  const c = await client(ledger);
  await c.open({ payer, lamports: SOL });
  await c.open({ payer, lamports: SOL });
  chain.accounts.set(bob, { owner: SYSTEM, data: new Uint8Array(), lamports: 1n, executable: true });
  signed.length = 0;
  const send = (to: Address, lamports: bigint, index = 0) => c.send({ index, to, lamports, payer });
  await expect(send(alice, 0n)).rejects.toEqual(code("INVALID_AMOUNT"));
  await expect(send(alice, -1n)).rejects.toEqual(code("INVALID_AMOUNT"));
  await expect(send(alice, SOL + 1n)).rejects.toEqual(code("INSUFFICIENT_FUNDS"));
  await expect(send(alice, RENT - 1n)).rejects.toEqual(code("BELOW_RENT_MINIMUM"));
  await expect(send(bob, 5000n)).rejects.toEqual(code("RECIPIENT_IS_PROGRAM"));
  await expect(send(c.address(0), 5000n)).rejects.toEqual(code("INVALID_RECIPIENT"));
  await expect(send(c.address(2), 5000n)).rejects.toEqual(code("INVALID_RECIPIENT"));
  await expect(send("nope" as Address, 5000n)).rejects.toThrow();
  chain.accounts.set(alice, { owner: PROGRAM, data: new Uint8Array(41), lamports: RENT, executable: false });
  await expect(send(alice, 5000n)).rejects.toThrow("spent vault");
  await expect(c.withdraw({ index: 0, to: alice, payer })).rejects.toEqual(code("INVALID_RECIPIENT"));
  chain.accounts.delete(alice);
  await expect(send(alice, 5000n, 9)).rejects.toEqual(code("VAULT_NOT_OPEN"));
  await expect(c.retry({ index: 0, payer })).rejects.toEqual(code("NOTHING_PENDING"));
  expect(() => c.address(-1)).toThrow(TypeError);
  expect(signed).toEqual([]);
  expect(ledger.map.size).toBe(0);
});

test("a spent change vault stops the request instead of losing the change", async () => {
  const ledger = memoryLedger();
  const c = await client(ledger);
  await c.open({ payer, lamports: SOL });
  await c.open({ payer, lamports: SOL });
  await c.withdraw({ index: 1, to: bob, payer });
  ledger.map.set(c.address(0), { op: "split", lamports: "5000", to: alice, refund: 1 });
  await expect(c.retry({ index: 0, payer })).rejects.toEqual(code("CHANGE_VAULT_SPENT"));
});

describe("ledgers", () => {
  const record = (n: number): SpendRecord => ({ op: "split", lamports: String(n), to: SYSTEM, refund: n });
  const vault = SYSTEM;

  test("fileLedger: 20 parallel writers, one winner, private file", async () => {
    const dir = join(await mkdtemp(join(tmpdir(), "pq-ledger-")), "nested", "deeper");
    const stored = await Promise.all(Array.from({ length: 20 }, (_, i) => fileLedger(dir).putIfAbsent(vault, record(i))));
    expect(new Set(stored.map((r) => JSON.stringify(r))).size).toBe(1);
    expect(await fileLedger(dir).get(vault)).toEqual(stored[0]);
    expect(await readdir(dir)).toEqual([`${vault}.json`]);
    expect((await stat(join(dir, `${vault}.json`))).mode & 0o777).toBe(0o600);
  });

  test("a damaged record throws instead of looking empty", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pq-ledger-"));
    await writeFile(join(dir, `${vault}.json`), "");
    await expect(fileLedger(dir).get(vault)).rejects.toThrow();
    await expect(fileLedger(dir).putIfAbsent(vault, record(1))).rejects.toThrow();
    // The old web format stored SOL text, which must not be read as lamports.
    expect(() => parseRecord(`{"op":"split","amount":"1","to":"${SYSTEM}","refund":1}`)).toThrow("corrupt");
  });

  test("localStorageLedger keeps the first record", async () => {
    const data = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => data.set(k, v) });
    vi.stubGlobal("navigator", { locks: { request: async (_: string, fn: () => unknown) => fn() } });
    const ledger = localStorageLedger("k");
    expect(await ledger.get(vault)).toBeUndefined();
    expect(await ledger.putIfAbsent(vault, record(1))).toEqual(record(1));
    expect(await ledger.putIfAbsent(vault, record(2))).toEqual(record(1));
    expect(await localStorageLedger("k").get(vault)).toEqual(record(1));
    vi.unstubAllGlobals();
  });
});
