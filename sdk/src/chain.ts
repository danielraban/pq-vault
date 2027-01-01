// Chain access: instruction building, chain history and payer-signed sends.
// All Winternitz work happens in the signer (see signer.ts).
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
  getBase58Encoder,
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
  type Rpc,
  type RpcTransport,
  type Signature,
  type SolanaRpcApi,
} from "@solana/kit";
import { VaultError } from "./error.js";
import type { Payer } from "./payer.js";
import { checkSeed, wasm } from "./signer.js";

/** The live devnet deployment. There is no mainnet deployment. */
export const DEVNET = {
  rpcUrl: "https://api.devnet.solana.com",
  chain: "solana:devnet",
  programId: address("4ukQLsjHRwpygSiYqSoHobE9rTC9kokimZV1Wt2ANk5s"),
} as const;

const SYSTEM = address("11111111111111111111111111111111");
const COMPUTE_BUDGET = address("ComputeBudget111111111111111111111111111111");
/** Measured on devnet: split ~35.7k CU, close ~35.1k CU, open 1,395 CU. */
export const SPEND_CU = 40_000;
export const OPEN_CU = 6_000;
/** Bytes in a vault account: the one-time verifying key. */
export const VAULT_LEN = 41n;
export const MAX_INDEX = 10_000;

export type VaultRpc = Rpc<SolanaRpcApi>;

/**
 * An RPC that retries every call that fails in transport (rate limits,
 * network, 5xx): 0.5 s, 1 s, 2 s, ... JSON-RPC errors, such as a failed
 * preflight, come back as normal responses and are not retried. Resending a
 * transaction is safe: it is the same signed bytes, so it can land only once.
 */
export function createRpc(url: string): VaultRpc {
  const http = createDefaultRpcTransport({ url });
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
  return createSolanaRpcFromTransport(transport) as VaultRpc;
}

const bytes = (a: Address) => getAddressEncoder().encode(a) as Uint8Array;
const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** WASM and DataView silently wrap out-of-range numbers, so check here. */
function u64(n: bigint): bigint {
  if (typeof n !== "bigint" || n < 0n || n >= 1n << 64n) throw new VaultError("INVALID_AMOUNT", "lamports must be a bigint from 0 to 2^64 - 1");
  return n;
}

/** Vault address for key `index`. */
export function vaultAddress(seed: Uint8Array, index: number, program: Address = DEVNET.programId): Address {
  checkSeed(seed);
  if (!Number.isInteger(index) || index < 0 || index >= 2 ** 32) throw new TypeError("vault index must be an integer from 0");
  return getAddressDecoder().decode(wasm.vault_for(seed, index, bytes(program)).subarray(41, 73));
}

/** An open vault holds a key; a spent one keeps its account with a zeroed key. */
export const isOpenVault = (owner: Address, data: { length: number; some(f: (b: number) => boolean): boolean }, program: Address) =>
  owner === program && data.length === Number(VAULT_LEN) && data.some((b) => b !== 0);

const FETCH_BATCH = 4;

/** A request a key really signed, found in chain history. */
export type Signed = { digest: string; to: Address } & ({ op: "close" } | { op: "split"; lamports: string; change: Address });
/** What each failed transaction of one vault held. Keep it between attempts:
 * history spam then only delays a spend, as no transaction is read twice. */
export type History = Map<Signature, Signed[]>;

/** Digests key `index` really signed. See `signedRequests`. */
export const signedOnChain = async (rpc: VaultRpc, seed: Uint8Array, index: number, program: Address = DEVNET.programId): Promise<string[]> =>
  (await signedRequests(rpc, seed, index, program)).map((s) => s.digest);

/**
 * Requests key `index` really signed, rebuilt from its vault's full on-chain
 * history. Only failed transactions are fetched: a successful spend would
 * have left a tombstone, so for an open vault a revealed signature can only
 * sit in a failed one. Dust transfers succeed and are skipped, so history
 * spam cannot lock a vault. Only spends whose signature verifies count, so
 * forged entries cannot lock it either. Listed at `confirmed`, so failures
 * from seconds ago are seen. Unreadable history throws: the caller must
 * refuse to sign.
 */
export async function signedRequests(rpc: VaultRpc, seed: Uint8Array, index: number, program: Address, history: History = new Map()): Promise<Signed[]> {
  const vault = vaultAddress(seed, index, program);
  const failed: Signature[] = [];
  for (let before: Signature | undefined; ; ) {
    const page = await rpc.getSignaturesForAddress(vault, { limit: 1000, before, commitment: "confirmed" }).send();
    failed.push(...page.filter((p) => p.err !== null).map((p) => p.signature));
    if (page.length < 1000) break;
    before = page[page.length - 1].signature;
  }
  const unread = failed.filter((sig) => !history.has(sig));
  for (let i = 0; i < unread.length; i += FETCH_BATCH) {
    await Promise.all(unread.slice(i, i + FETCH_BATCH).map(async (sig) => history.set(sig, await verifiedInTx(rpc, seed, index, program, sig))));
  }
  return failed.flatMap((sig) => history.get(sig)!);
}

/** Newest transaction format this client reads. If a cluster accepts a newer
 * one, anyone can make a vault's history unreadable with it. */
const MAX_TX_VERSION = 1;

async function verifiedInTx(rpc: VaultRpc, seed: Uint8Array, index: number, program: Address, signature: Signature): Promise<Signed[]> {
  const tx = await rpc.getTransaction(signature, { encoding: "base64", maxSupportedTransactionVersion: MAX_TX_VERSION, commitment: "confirmed" }).send();
  if (!tx) throw new VaultError("HISTORY_UNREADABLE", `could not read transaction ${signature}; refusing to sign`);
  const wire = getBase64Encoder().encode(tx.transaction[0]);
  const msg = getCompiledTransactionMessageDecoder().decode(getTransactionDecoder().decode(wire).messageBytes);
  // A spend can also sit in a call from another program, or name accounts
  // through a lookup table. Without that metadata we cannot tell.
  const { loadedAddresses, computeUnitsConsumed } = tx.meta ?? {};
  // A transaction that failed to load only paid its fee. Every call costs
  // compute, so 0 units means no program ran and no inner call exists. Anyone
  // can land one that lists this vault, so it must not count as unreadable.
  const innerInstructions = tx.meta?.innerInstructions ?? (computeUnitsConsumed === 0n ? [] : null);
  if (!innerInstructions) throw new VaultError("HISTORY_UNREADABLE", `no inner instructions recorded for ${signature}; refusing to sign`);
  const addresses = [...msg.staticAccounts, ...(loadedAddresses?.writable ?? []), ...(loadedAddresses?.readonly ?? [])];
  const resolve = (i: number): Address => {
    if (!addresses[i]) throw new VaultError("HISTORY_UNREADABLE", `could not resolve an account of ${signature}; refusing to sign`);
    return addresses[i];
  };
  const calls = [
    ...("instructions" in msg
      ? msg.instructions.map((ix) => ({ program: ix.programAddressIndex, accounts: ix.accountIndices ?? [], data: ix.data ?? new Uint8Array() }))
      : msg.instructionHeaders.map((h, i) => ({
          program: h.programAccountIndex,
          accounts: msg.instructionPayloads[i].instructionAccountIndices,
          data: msg.instructionPayloads[i].instructionData,
        }))),
    ...innerInstructions.flatMap(({ instructions }) =>
      instructions.map((ix) => ({ program: ix.programIdIndex, accounts: ix.accounts, data: getBase58Encoder().encode(ix.data) })),
    ),
  ];
  const out: Signed[] = [];
  for (const call of calls) {
    if (resolve(call.program) !== program) continue;
    const keys = new Uint8Array(call.accounts.flatMap((i) => [...bytes(resolve(i))]));
    const d = wasm.signed_digest(seed, index, bytes(program), call.data as Uint8Array, keys);
    if (d.length !== 32) continue;
    // Verified, so the layout is known: [1, amount, ...] with accounts vault,
    // recipient, change; or [2, ...] with accounts vault, recipient.
    const digest = toHex(d);
    const to = resolve(call.accounts[1]);
    if (call.data[0] !== 1) out.push({ digest, op: "close", to });
    else {
      const lamports = new DataView(call.data.buffer, call.data.byteOffset).getBigUint64(1, true).toString();
      out.push({ digest, op: "split", lamports, to, change: resolve(call.accounts[2]) });
    }
  }
  return out;
}

/** Digest the program will check for this request, as hex. `amount` and
 * `change` do not matter when `close` is true. */
export function requestDigest(program: Address, vault: Address, close: boolean, amount: bigint, to: Address, change: Address | null): string {
  return toHex(wasm.request_digest(bytes(program), bytes(vault), close, u64(amount), bytes(to), change ? bytes(change) : new Uint8Array(32)));
}

const w = (a: Address) => ({ address: a, role: AccountRole.WRITABLE });

/** Open vault `index`. Reveals only the public key. */
export function openIx(seed: Uint8Array, index: number, payer: Address, program: Address = DEVNET.programId): Instruction {
  return {
    programAddress: program,
    accounts: [
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      w(vaultAddress(seed, index, program)),
      { address: SYSTEM, role: AccountRole.READONLY },
    ],
    data: wasm.open_data(seed, index, bytes(program)),
  };
}

export function transferIx(from: Address, to: Address, lamports: bigint): Instruction {
  const data = new Uint8Array(12);
  const view = new DataView(data.buffer);
  view.setUint32(0, 2, true); // SystemInstruction::Transfer
  view.setBigUint64(4, u64(lamports), true);
  return {
    programAddress: SYSTEM,
    accounts: [{ address: from, role: AccountRole.WRITABLE_SIGNER }, w(to)],
    data,
  };
}

/** SIGNS with the one-time key of vault `index`: send `amount` to `to` and
 * the rest to vault `change`, which must be open. */
export function splitIx(seed: Uint8Array, index: number, amount: bigint, to: Address, change: number, program: Address = DEVNET.programId): Instruction {
  const changeAddr = vaultAddress(seed, change, program);
  return {
    programAddress: program,
    accounts: [w(vaultAddress(seed, index, program)), w(to), w(changeAddr)],
    data: wasm.split_data(seed, index, bytes(program), u64(amount), bytes(to), bytes(changeAddr)),
  };
}

/** SIGNS with the one-time key of vault `index`: send everything to `to`. */
export function closeIx(seed: Uint8Array, index: number, to: Address, program: Address = DEVNET.programId): Instruction {
  return {
    programAddress: program,
    accounts: [w(vaultAddress(seed, index, program)), w(to)],
    data: wasm.close_data(seed, index, bytes(program), bytes(to)),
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

/** Most this client pays per compute unit, in micro-lamports: 0.001 SOL for a
 * spend. The RPC suggests the price, so it must not be able to drain the payer. */
const MAX_CU_PRICE = 25_000_000n;

/** Median recent priority fee on these accounts, micro-lamports per CU. */
async function priorityFee(rpc: VaultRpc, accounts: Address[]): Promise<bigint> {
  try {
    const fees = (await rpc.getRecentPrioritizationFees(accounts).send())
      .map((f) => f.prioritizationFee)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const median = fees[fees.length >> 1] ?? 0n;
    return median < MAX_CU_PRICE ? median : MAX_CU_PRICE;
  } catch {
    return 0n;
  }
}

export type Sent = { signature: Signature; computeUnits: bigint | null; ms: number };

/** Have the payer sign (fee payer only), send, wait for confirmation. */
export async function sendTransaction(rpc: VaultRpc, payer: Payer, chain: `solana:${string}`, cu: number, ixs: Instruction[]): Promise<Sent> {
  const t0 = performance.now();
  const writable = ixs.flatMap((ix) => (ix.accounts ?? []).filter((a) => a.role & 1).map((a) => a.address));
  const [{ value: blockhash }, fee] = await Promise.all([rpc.getLatestBlockhash({ commitment: "confirmed" }).send(), priorityFee(rpc, writable)]);
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(payer.address, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions([...budget(cu, fee), ...ixs], m),
  );
  const unsigned = new Uint8Array(getTransactionEncoder().encode(compileTransaction(message)));
  const wire = getBase64Decoder().decode(await payer.signTransaction(unsigned, chain)) as Base64EncodedWireTransaction;
  const signature = await rpc.sendTransaction(wire, { encoding: "base64", preflightCommitment: "confirmed" }).send();
  await confirm(rpc, signature);
  const ms = Math.round(performance.now() - t0);
  // It has landed. Failing to read its cost must not look like a failed send.
  const info = await rpc
    .getTransaction(signature, { commitment: "confirmed", encoding: "base64", maxSupportedTransactionVersion: 0 })
    .send()
    .catch(() => null);
  return { signature, computeUnits: info?.meta?.computeUnitsConsumed ?? null, ms };
}

async function confirm(rpc: VaultRpc, signature: Signature) {
  for (let i = 0; i < 120; i++) {
    const { value } = await rpc.getSignatureStatuses([signature]).send();
    const s = value[0];
    if (s?.err) {
      const why = JSON.stringify(s.err, (_, v) => (typeof v === "bigint" ? v.toString() : v));
      throw new VaultError("TRANSACTION_FAILED", `transaction failed: ${why}`);
    }
    if (s?.confirmationStatus === "confirmed" || s?.confirmationStatus === "finalized") return;
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new VaultError("NOT_CONFIRMED", `not confirmed after 48s: ${signature}`);
}
