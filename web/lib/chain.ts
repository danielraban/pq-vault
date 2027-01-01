// Chain access for the browser: vault discovery, instruction building and
// wallet-signed sends. All Winternitz work happens in the WASM build of
// pq-vault-core, the same code the CLI and tests run.
import init, * as wasm from "./wasm/pq_vault_core.js";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createDefaultRpcTransport,
  createSolanaRpcFromTransport,
  createTransactionMessage,
  getAddressDecoder,
  getAddressEncoder,
  getBase64Decoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Base64EncodedWireTransaction,
  type Instruction,
  type RpcTransport,
  type Signature,
} from "@solana/kit";
import type { Wallet, WalletAccount } from "@wallet-standard/base";
import { SolanaSignTransaction, type SolanaSignTransactionFeature } from "@solana/wallet-standard-features";

/** Each cluster's public RPC, wallet chain id and explorer suffix. A custom
 * NEXT_PUBLIC_RPC must also be added to connect-src in vercel.json. */
const CLUSTERS = {
  devnet: { rpc: "https://api.devnet.solana.com", chain: "solana:devnet", explorer: "?cluster=devnet" },
  mainnet: { rpc: "https://api.mainnet-beta.solana.com", chain: "solana:mainnet", explorer: "" },
} as const;
const clusterName = process.env.NEXT_PUBLIC_CLUSTER ?? "devnet";
if (!(clusterName in CLUSTERS)) throw new Error(`NEXT_PUBLIC_CLUSTER must be devnet or mainnet, got ${clusterName}`);
export const CLUSTER = clusterName as keyof typeof CLUSTERS;
const cluster = CLUSTERS[CLUSTER];
export const PROGRAM = address(process.env.NEXT_PUBLIC_PROGRAM ?? "4ukQLsjHRwpygSiYqSoHobE9rTC9kokimZV1Wt2ANk5s");
const RPC_URL = process.env.NEXT_PUBLIC_RPC ?? cluster.rpc;
const SYSTEM = address("11111111111111111111111111111111");
const COMPUTE_BUDGET = address("ComputeBudget111111111111111111111111111111");
/** Measured on devnet: split ~35.7k CU, close ~35.1k CU, open 1,395 CU. */
export const SPEND_CU = 40_000;
export const OPEN_CU = 6_000;

/**
 * Retry every RPC call that fails in transport (rate limits, network, 5xx):
 * 0.5 s, 1 s, 2 s, ... JSON-RPC errors, such as a failed preflight, come back
 * as normal responses and are not retried. Resending a transaction is safe:
 * it is the same signed bytes, so it can land only once.
 */
const http = createDefaultRpcTransport({ url: RPC_URL });
const transport: RpcTransport = async (request) => {
  for (let i = 1, wait = 500; ; i++, wait *= 2) {
    try {
      return await http(request);
    } catch (e) {
      if (i >= 6) throw e;
      await new Promise((r) => setTimeout(r, wait));
    }
  }
};

export const rpc = createSolanaRpcFromTransport(transport);
const addrEnc = getAddressEncoder();
const addrDec = getAddressDecoder();
const programBytes = addrEnc.encode(PROGRAM) as Uint8Array;
const bytes = (a: Address) => addrEnc.encode(a) as Uint8Array;

let ready: Promise<unknown> | undefined;
export const loadWasm = () => (ready ??= init());

/** Seed backup as 24 BIP39 words, and back from words or 64 hex characters.
 * Call after `loadWasm()`. */
export const seedToWords = (seed: Uint8Array): string => wasm.seed_to_words(seed);
export const parseBackup = (text: string): Uint8Array => wasm.parse_backup(text);

export const explorer = (sig: string) => `https://explorer.solana.com/tx/${sig}${cluster.explorer}`;

/** `lamports` is what a spend may move: balance above the tombstone rent. */
export type Vault = { index: number; address: Address; lamports: bigint };

/** Rent a vault keeps forever as a tombstone after it is spent. */
let rentCache: bigint | undefined;
export async function vaultRent(): Promise<bigint> {
  return (rentCache ??= await rpc.getMinimumBalanceForRentExemption(41n).send());
}
export const newAccountRent = () => rpc.getMinimumBalanceForRentExemption(0n).send();

/** Vault address for key `index`. Call after `loadWasm()`. */
export function vaultAddress(seed: Uint8Array, index: number): Address {
  const out = wasm.vault_for(seed, index, programBytes);
  return addrDec.decode(out.subarray(41, 73));
}

const MAX_INDEX = 10_000;
const BATCH = 100;

/**
 * Walk indices from 0 in batches of 100 accounts per RPC call. An open vault
 * holds a key; a spent one is a tombstone (program-owned, zeroed key) that
 * can never reopen; no account means the key never held funds. The first
 * index with no account and no ledger entry is where the next vault goes.
 * Only the seed and current account state are needed, no history, so this
 * works on any RPC and after restoring the seed on a new device.
 */
export async function scan(seed: Uint8Array, reserved: (i: number) => boolean): Promise<{ open: Vault[]; fresh: number }> {
  const open: Vault[] = [];
  const rent = await vaultRent();
  for (let start = 0; start < MAX_INDEX; start += BATCH) {
    const addrs = Array.from({ length: BATCH }, (_, i) => vaultAddress(seed, start + i));
    const { value } = await rpc.getMultipleAccounts(addrs, { encoding: "base64" }).send();
    for (let i = 0; i < BATCH; i++) {
      const acct = value[i];
      if (!acct) {
        if (!reserved(start + i)) return { open, fresh: start + i };
        continue;
      }
      const data = getBase64Encoder().encode(acct.data[0]);
      if (acct.owner === PROGRAM && data.length === 41 && data.some((b) => b !== 0)) {
        open.push({ index: start + i, address: addrs[i], lamports: acct.lamports - rent });
      }
    }
  }
  throw new Error(`no fresh index below ${MAX_INDEX}`);
}

const FETCH_BATCH = 4;

/**
 * Digests key `index` really signed, rebuilt from its vault's full on-chain
 * history. Only failed transactions are fetched: a successful spend would
 * have left a tombstone, so for an open vault a revealed signature can only
 * sit in a failed one. Dust transfers succeed and are skipped, so history
 * spam cannot lock a vault. Only spends whose signature verifies count, so
 * forged entries cannot lock it either. Listed at `confirmed`, so failures
 * from seconds ago are seen. Unreadable history throws: the caller must
 * refuse to sign.
 */
export async function signedOnChain(seed: Uint8Array, index: number): Promise<string[]> {
  const vault = vaultAddress(seed, index);
  const failed: Signature[] = [];
  for (let before: Signature | undefined; ; ) {
    const page = await rpc.getSignaturesForAddress(vault, { limit: 1000, before, commitment: "confirmed" }).send();
    failed.push(...page.filter((p) => p.err !== null).map((p) => p.signature));
    if (page.length < 1000) break;
    before = page[page.length - 1].signature;
  }
  const out: string[] = [];
  for (let i = 0; i < failed.length; i += FETCH_BATCH) {
    const batch = await Promise.all(failed.slice(i, i + FETCH_BATCH).map((sig) => verifiedInTx(seed, index, sig)));
    out.push(...batch.flat());
  }
  return out;
}

async function verifiedInTx(seed: Uint8Array, index: number, signature: Signature): Promise<string[]> {
  const tx = await rpc.getTransaction(signature, { encoding: "base64", maxSupportedTransactionVersion: 0, commitment: "confirmed" }).send();
  if (!tx) throw new Error(`could not read transaction ${signature}; refusing to sign`);
  const wire = getBase64Encoder().encode(tx.transaction[0]);
  const msg = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(wire).messageBytes);
  // Legacy and v0 messages carry `instructions`; every vault spend is one of these.
  if (!("instructions" in msg)) throw new Error(`unsupported message version in ${signature}`);
  const out: string[] = [];
  for (const ix of msg.instructions) {
    if (msg.staticAccounts[ix.programAddressIndex] !== PROGRAM) continue;
    const keys = new Uint8Array((ix.accountIndices ?? []).flatMap((i: number) => (msg.staticAccounts[i] ? [...bytes(msg.staticAccounts[i])] : [])));
    const d = wasm.signed_digest(seed, index, programBytes, (ix.data ?? new Uint8Array()) as Uint8Array, keys);
    if (d.length === 32) out.push(toHex(d));
  }
  return out;
}

/** Digest the program will check for this request. */
export function requestDigest(vault: Address, close: boolean, amount: bigint, to: Address, refund: Address | null): string {
  return toHex(wasm.request_digest(programBytes, bytes(vault), close, amount, bytes(to), refund ? bytes(refund) : new Uint8Array(32)));
}

const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

const w = (a: Address) => ({ address: a, role: AccountRole.WRITABLE });

export function openIx(seed: Uint8Array, index: number, payer: Address): Instruction {
  return {
    programAddress: PROGRAM,
    accounts: [
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      w(vaultAddress(seed, index)),
      { address: SYSTEM, role: AccountRole.READONLY },
    ],
    data: wasm.open_data(seed, index, programBytes),
  };
}

export function transferIx(from: Address, to: Address, lamports: bigint): Instruction {
  const data = new Uint8Array(12);
  const view = new DataView(data.buffer);
  view.setUint32(0, 2, true); // SystemInstruction::Transfer
  view.setBigUint64(4, lamports, true);
  return {
    programAddress: SYSTEM,
    accounts: [{ address: from, role: AccountRole.WRITABLE_SIGNER }, w(to)],
    data,
  };
}

export function splitIx(seed: Uint8Array, index: number, amount: bigint, to: Address, refund: number): Instruction {
  const refundAddr = vaultAddress(seed, refund);
  return {
    programAddress: PROGRAM,
    accounts: [w(vaultAddress(seed, index)), w(to), w(refundAddr)],
    data: wasm.split_data(seed, index, programBytes, amount, bytes(to), bytes(refundAddr)),
  };
}

export function closeIx(seed: Uint8Array, index: number, to: Address): Instruction {
  return {
    programAddress: PROGRAM,
    accounts: [w(vaultAddress(seed, index)), w(to)],
    data: wasm.close_data(seed, index, programBytes, bytes(to)),
  };
}

function budget(cu: number, microLamports: bigint): Instruction[] {
  const limit = new Uint8Array(5);
  limit[0] = 2;
  new DataView(limit.buffer).setUint32(1, cu, true);
  const price = new Uint8Array(9);
  price[0] = 3;
  new DataView(price.buffer).setBigUint64(1, microLamports, true);
  return [
    { programAddress: COMPUTE_BUDGET, data: limit },
    { programAddress: COMPUTE_BUDGET, data: price },
  ];
}

/** Median recent priority fee on these accounts, micro-lamports per CU. */
async function priorityFee(accounts: Address[]): Promise<bigint> {
  try {
    const fees = (await rpc.getRecentPrioritizationFees(accounts).send())
      .map((f) => f.prioritizationFee)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return fees[fees.length >> 1] ?? 0n;
  } catch {
    return 0n;
  }
}

export type Sent = { signature: Signature; computeUnits: bigint | null; ms: number };

/** Sign with the wallet (fee payer only), send, wait for confirmation. */
export async function send(wallet: Wallet, account: WalletAccount, cu: number, ixs: Instruction[]): Promise<Sent> {
  const t0 = performance.now();
  const payer = address(account.address);
  const writable = ixs.flatMap((ix) => (ix.accounts ?? []).filter((a) => a.role & 1).map((a) => a.address));
  const [{ value: blockhash }, fee] = await Promise.all([rpc.getLatestBlockhash().send(), priorityFee(writable)]);
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(payer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions([...budget(cu, fee), ...ixs], m),
  );
  const tx = getTransactionEncoder().encode(compileTransaction(message)) as Uint8Array;
  const feature = (wallet.features as Partial<SolanaSignTransactionFeature>)[SolanaSignTransaction];
  if (!feature) throw new Error(`${wallet.name} cannot sign Solana transactions`);
  const [{ signedTransaction }] = await feature.signTransaction({ account, transaction: tx, chain: cluster.chain });
  const wire = getBase64Decoder().decode(signedTransaction) as Base64EncodedWireTransaction;
  const signature = await rpc.sendTransaction(wire, { encoding: "base64", preflightCommitment: "confirmed" }).send();
  await confirm(signature);
  const ms = Math.round(performance.now() - t0);
  const info = await rpc.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }).send();
  return { signature, computeUnits: info?.meta?.computeUnitsConsumed ?? null, ms };
}

async function confirm(signature: Signature) {
  for (let i = 0; i < 120; i++) {
    const { value } = await rpc.getSignatureStatuses([signature]).send();
    const s = value[0];
    if (s?.err) throw new Error(`transaction failed: ${JSON.stringify(s.err, (_, v) => (typeof v === "bigint" ? v.toString() : v))}`);
    if (s?.confirmationStatus === "confirmed" || s?.confirmationStatus === "finalized") return;
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`not confirmed after 48s: ${signature}`);
}
