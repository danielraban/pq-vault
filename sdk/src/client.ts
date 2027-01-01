// The safe client. Every spend runs the same steps in the same order: check
// the request, check what the key already signed on-chain, commit the key in
// the ledger, and only then sign.
import { address, getBase64Encoder, type Address } from "@solana/kit";
import {
  closeIx,
  createRpc,
  DEVNET,
  isOpenVault,
  MAX_INDEX,
  OPEN_CU,
  openIx,
  requestDigest,
  sendTransaction,
  signedRequests,
  SPEND_CU,
  splitIx,
  transferIx,
  VAULT_LEN,
  vaultAddress,
  type History,
  type Sent,
  type VaultRpc,
} from "./chain.js";
import { VaultError } from "./error.js";
import type { Ledger, SpendRecord } from "./ledger.js";
import type { Payer } from "./payer.js";
import { checkSeed, loadSigner } from "./signer.js";

export type VaultClientOptions = {
  /** The 32-byte seed that derives every vault key. */
  seed: Uint8Array;
  /** Durable record of what each key signed. Every client of this seed must share it. */
  ledger: Ledger;
  /** Default: public devnet, which is rate limited. */
  rpcUrl?: string;
  /** Your own kit RPC, used instead of `rpcUrl`. */
  rpc?: VaultRpc;
  programId?: Address;
  /** Wallet Standard chain id passed to the payer. */
  chain?: `solana:${string}`;
};

/** An open vault. `lamports` is what a spend may move: the balance above the
 * rent that stays behind. `pending` is set once its key is committed. */
export type Vault = { index: number; address: Address; lamports: bigint; pending?: SpendRecord };

export type VaultClient = {
  /** Address of vault `index`. */
  address(index: number): Address;
  /** Every open vault, and the index the next new vault will use. */
  scan(): Promise<{ open: Vault[]; next: number }>;
  /** Open the next fresh vault and deposit `lamports` into it. Pass `index`
   * (the `next` from `scan`) to make a repeat safe: a vault opens only once,
   * so a second try cannot deposit twice. Without it, every call opens
   * another vault. */
  open(o: { payer: Payer; lamports: bigint; index?: number }): Promise<Sent & { index: number }>;
  /** Send from a vault. The rest moves to a new vault, `change`, and the old
   * one is spent for good. Calling again with the same recipient and amount
   * resumes a send that did not confirm. */
  send(o: { index: number; to: Address; lamports: bigint; payer: Payer }): Promise<Sent & { change: number }>;
  /** Send a vault's whole balance and spend it. Safe to call again. */
  withdraw(o: { index: number; to: Address; payer: Payer }): Promise<Sent>;
  /** The request this vault's key is committed to, if any. */
  pending(index: number): Promise<SpendRecord | undefined>;
  /** Send the pending request again, exactly as recorded. If the ledger was
   * lost, the request is recovered from a failed transaction on-chain. */
  retry(o: { index: number; payer: Payer }): Promise<Sent>;
};

const BATCH = 100;
/** Stop scanning after this many unopened indices at the end of a batch. */
const GAP = 20;

export async function createVaultClient(options: VaultClientOptions): Promise<VaultClient> {
  const { ledger, programId = DEVNET.programId, chain = DEVNET.chain, rpcUrl = DEVNET.rpcUrl } = options;
  checkSeed(options.seed);
  if (!ledger) throw new TypeError("a ledger is required: without it a key could sign twice and be forged");
  const seed = Uint8Array.from(options.seed); // a real copy: Buffer.slice() shares memory
  const rpc = options.rpc ?? createRpc(rpcUrl);
  await loadSigner();

  const at = (index: number) => vaultAddress(seed, index, programId);
  let rentCache: bigint | undefined;
  const vaultRent = async () => (rentCache ??= await rpc.getMinimumBalanceForRentExemption(VAULT_LEN).send());

  const accounts = async (addresses: Address[]) => {
    const { value } = await rpc.getMultipleAccounts(addresses, { encoding: "base64", commitment: "confirmed" }).send();
    return value.map((a) => {
      if (!a) return null;
      const open = isOpenVault(a.owner, getBase64Encoder().encode(a.data[0]), programId);
      // Anyone can send lamports to an unopened address; that is not a spent vault.
      return { lamports: a.lamports, executable: a.executable, open, spent: a.owner === programId && !open };
    });
  };

  const histories = new Map<number, History>();
  const signedBy = (index: number) => {
    const history = histories.get(index) ?? new Map();
    histories.set(index, history);
    return signedRequests(rpc, seed, index, programId, history);
  };

  /** The request an open vault's key signed according to the chain, for a
   * lost ledger. */
  const recover = async (index: number): Promise<SpendRecord | undefined> => {
    const [vault] = await accounts([at(index)]);
    if (!vault?.open) return undefined;
    const [signed] = await signedBy(index);
    if (!signed) return undefined;
    if (signed.op === "close") return { op: "close", to: signed.to };
    for (let refund = 0; refund < MAX_INDEX; refund++) {
      if (at(refund) === signed.change) return { op: "split", lamports: signed.lamports, to: signed.to, refund };
    }
    throw new VaultError("KEY_COMMITTED", `the key of vault ${index} signed a send with unknown change vault ${signed.change}`);
  };

  const digestOf = (vault: Address, r: SpendRecord) =>
    r.op === "split"
      ? requestDigest(programId, vault, false, BigInt(r.lamports), r.to, at(r.refund))
      : requestDigest(programId, vault, true, 0n, r.to, null);

  // One state-changing call at a time, so two calls cannot pick the same
  // fresh index.
  let tail: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn);
    tail = run.catch(() => {});
    return run;
  };

  /**
   * Walk indices from 0 in batches. An open vault holds a key; a spent one is
   * a tombstone that can never reopen; anything else never held a key, even
   * if someone already sent SOL to its address. The next vault goes to the
   * first such index that no ledger entry or pending send (`reserved`, change
   * index to sending index) has claimed. Claimed indices leave gaps, and a
   * later vault can claim an earlier index, so `next` is picked after the walk.
   */
  async function survey() {
    const open: Vault[] = [];
    const reserved = new Map<number, number>();
    const unopened: number[] = [];
    const rent = await vaultRent();
    for (let start = 0; start < MAX_INDEX; start += BATCH) {
      const addrs = Array.from({ length: BATCH }, (_, i) => at(start + i));
      const found = await accounts(addrs);
      for (const [i, acct] of found.entries()) {
        const index = start + i;
        if (acct?.open) {
          const pending = await ledger.get(addrs[i]);
          if (pending?.op === "split") reserved.set(pending.refund, index);
          open.push({ index, address: addrs[i], lamports: acct.lamports - rent, pending });
        } else if (!acct?.spent) {
          unopened.push(index);
        }
      }
      if (found.slice(-GAP).some((a) => a?.open || a?.spent)) continue;
      for (const next of unopened) {
        if (!reserved.has(next) && !(await ledger.get(at(next)))) return { open, next, reserved };
      }
    }
    throw new VaultError("NO_FRESH_KEY", `no fresh key below index ${MAX_INDEX}`);
  }

  const notReserved = (reserved: Map<number, number>, index: number) => {
    const by = reserved.get(index);
    if (by !== undefined && by !== index) {
      throw new VaultError("CHANGE_VAULT_RESERVED", `vault ${index} is the change vault of the pending send from vault ${by}; retry that first`);
    }
  };

  /**
   * Check a spend fully, commit the key to it, then sign and send. Nothing is
   * recorded or signed for a request the program would reject, since even a
   * failed transaction makes its signature public.
   */
  async function spend(index: number, record: SpendRecord, payer: Payer, reserved: Map<number, number>): Promise<Sent> {
    const vault = at(index);
    const to = address(record.to);
    const refund = record.op === "split" ? at(record.refund) : null;
    if (to === vault || to === refund) throw new VaultError("INVALID_RECIPIENT", "recipient cannot be the vault or its change vault");

    const [rent, minNew, [acct, toAcct, refundAcct]] = await Promise.all([
      vaultRent(),
      rpc.getMinimumBalanceForRentExemption(0n).send(),
      accounts(refund ? [vault, to, refund] : [vault, to]),
    ]);
    if (acct?.spent) throw new VaultError("VAULT_SPENT", `vault ${index} is already spent`);
    if (!acct?.open) throw new VaultError("VAULT_NOT_OPEN", `vault ${index} is not open`);
    const balance = acct.lamports - rent;
    const amount = record.op === "split" ? BigInt(record.lamports) : balance;
    if (amount <= 0n) throw new VaultError("INVALID_AMOUNT", "amount must be more than 0");
    if (amount > balance) throw new VaultError("INSUFFICIENT_FUNDS", `vault ${index} holds ${sol(balance)} SOL`);
    if (!toAcct && amount < minNew) {
      throw new VaultError("BELOW_RENT_MINIMUM", `${to} is a new account and needs at least ${sol(minNew)} SOL`);
    }
    if (refundAcct?.spent) {
      throw new VaultError("CHANGE_VAULT_SPENT", "the change vault of this request is already spent, so it can never succeed");
    }

    // Spending it would leave that send with nowhere to put its change, ever.
    notReserved(reserved, index);

    const digest = digestOf(vault, record);
    const prior = await ledger.get(vault);
    if (prior && digestOf(vault, prior) !== digest) throw committed(index, prior);
    const signed = await signedBy(index);
    const other = signed.find((s) => s.digest !== digest);
    if (other) throw committed(index, other);
    // A committed split may still go to a recipient that was spent since: the
    // key can sign nothing else, and refusing would lock the change as well.
    if (!(refund && (prior || signed.length))) {
      if (toAcct?.executable) throw new VaultError("RECIPIENT_IS_PROGRAM", `${to} is a program; SOL sent there is lost`);
      if (toAcct?.spent) throw new VaultError("INVALID_RECIPIENT", `${to} is a spent vault; SOL sent there is lost`);
    }
    // Reading history can take seconds. If another process opened the chosen
    // change vault meanwhile, it may also spend it, and then this request could
    // never succeed. Opening and spending take two confirmed transactions, so a
    // check right before the commit is enough.
    let change = refundAcct;
    if (!prior && !signed.length && refund) {
      [change] = await accounts([refund]);
      // If it opened the vault for this same spend, the ledger decides below.
      if ((change?.open || change?.spent) && !(await ledger.get(vault))) {
        throw new VaultError("CHANGE_VAULT_TAKEN", `another process just opened the chosen change vault; nothing was signed, so send again`);
      }
    }
    // The stored record decides, not ours: another process may have won.
    const stored = await ledger.putIfAbsent(vault, record);
    if (digestOf(vault, stored) !== digest) throw committed(index, stored);

    if (record.op === "close") return sendTransaction(rpc, payer, chain, SPEND_CU, [closeIx(seed, index, to, programId)]);
    // Open the change vault in its own transaction so the spend fits in 1232 bytes.
    if (!change?.open) await sendTransaction(rpc, payer, chain, OPEN_CU, [openIx(seed, record.refund, payer.address, programId)]);
    return sendTransaction(rpc, payer, chain, SPEND_CU, [splitIx(seed, index, amount, to, record.refund, programId)]);
  }

  return {
    address: at,
    async scan() {
      const { open, next } = await survey();
      return { open, next };
    },
    pending: async (index) => ledger.get(at(index)),
    open: ({ payer, lamports, index: wanted }) =>
      exclusive(async () => {
        if (lamports < 0n) throw new VaultError("INVALID_AMOUNT", "deposit cannot be negative");
        const { open, next, reserved } = await survey();
        const index = wanted ?? next;
        if (index !== next) {
          notReserved(reserved, index);
          if (open.some((v) => v.index === index)) throw new VaultError("VAULT_ALREADY_OPEN", `vault ${index} is already open; an earlier try may have landed`);
          if (index > next || !Number.isInteger(index) || index < 0) throw new VaultError("INVALID_INDEX", `the next vault to open is ${next}`);
          throw new VaultError("VAULT_SPENT", `the key of vault ${index} is already used`);
        }
        const ixs = [openIx(seed, index, payer.address, programId)];
        if (lamports > 0n) ixs.push(transferIx(payer.address, at(index), lamports));
        return { index, ...(await sendTransaction(rpc, payer, chain, OPEN_CU, ixs)) };
      }),
    send: ({ index, to, lamports, payer }) =>
      exclusive(async () => {
        const { next, reserved } = await survey();
        const prior = (await ledger.get(at(index))) ?? (await recover(index));
        const same = prior?.op === "split" && prior.to === to && BigInt(prior.lamports) === lamports;
        if (prior && !same) throw committed(index, prior);
        const change = same ? prior.refund : next;
        const sent = await spend(index, { op: "split", lamports: lamports.toString(), to, refund: change }, payer, reserved);
        return { change, ...sent };
      }),
    withdraw: ({ index, to, payer }) => exclusive(async () => spend(index, { op: "close", to }, payer, (await survey()).reserved)),
    retry: ({ index, payer }) =>
      exclusive(async () => {
        const { reserved } = await survey();
        const record = (await ledger.get(at(index))) ?? (await recover(index));
        if (!record) throw new VaultError("NOTHING_PENDING", `vault ${index} has no pending request`);
        return spend(index, record, payer, reserved);
      }),
  };
}

/** Lamports as SOL, for messages. */
const sol = (l: bigint) => `${l / 10n ** 9n}.${(l % 10n ** 9n).toString().padStart(9, "0")}`.replace(/\.?0+$/, "");

const committed = (index: number, r: { op: "close"; to: Address } | { op: "split"; lamports: string; to: Address }) =>
  new VaultError(
    "KEY_COMMITTED",
    `the key of vault ${index} is committed to another request: ${r.op === "close" ? "withdraw everything" : `send ${sol(BigInt(r.lamports))} SOL`} to ${r.to}. Repeat exactly that; anything else could be forged`,
  );
