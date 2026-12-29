// Chain access for the browser: vault discovery, instruction building and
// wallet-signed sends. All Winternitz work happens in the WASM build of
// pq-vault-core, the same code the CLI and tests run.
import init, * as wasm from "./wasm/pq_vault_core.js";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createSolanaRpc,
  createTransactionMessage,
  getAddressDecoder,
  getAddressEncoder,
  getBase64Decoder,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Base64EncodedWireTransaction,
  type Instruction,
  type Signature,
} from "@solana/kit";
import type { Wallet, WalletAccount } from "@wallet-standard/base";
import { SolanaSignTransaction, type SolanaSignTransactionFeature } from "@solana/wallet-standard-features";

export const CLUSTER = process.env.NEXT_PUBLIC_CLUSTER ?? "devnet";
export const PROGRAM = address(process.env.NEXT_PUBLIC_PROGRAM ?? "4ukQLsjHRwpygSiYqSoHobE9rTC9kokimZV1Wt2ANk5s");
const RPC_URL = process.env.NEXT_PUBLIC_RPC ?? `https://api.${CLUSTER}.solana.com`;
const SYSTEM = address("11111111111111111111111111111111");
const COMPUTE_BUDGET = address("ComputeBudget111111111111111111111111111111");
/** Measured on devnet: split 35,523 CU, close 35,417 CU, open 1,395 CU. */
export const SPEND_CU = 40_000;
export const OPEN_CU = 6_000;

export const rpc = createSolanaRpc(RPC_URL);
const addrEnc = getAddressEncoder();
const addrDec = getAddressDecoder();
const programBytes = addrEnc.encode(PROGRAM) as Uint8Array;
const bytes = (a: Address) => addrEnc.encode(a) as Uint8Array;

let ready: Promise<unknown> | undefined;
export const loadWasm = () => (ready ??= init());

export const explorer = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=${CLUSTER}`;

export type Vault = { index: number; address: Address; lamports: bigint };

/** Vault address for key `index`. Call after `loadWasm()`. */
export function vaultAddress(seed: Uint8Array, index: number): Address {
  const out = wasm.vault_for(seed, index, programBytes);
  return addrDec.decode(out.subarray(41, 73));
}

/**
 * Walk indices from 0. Open vaults are listed. A closed vault and a
 * never-used key look the same as accounts, so address history tells them
 * apart: the first index with no history is where the next vault goes. This
 * needs no local state, so restoring the seed on a new device just works.
 */
export async function scan(seed: Uint8Array): Promise<{ open: Vault[]; fresh: number }> {
  const open: Vault[] = [];
  const BATCH = 10;
  for (let start = 0; ; start += BATCH) {
    const addrs = Array.from({ length: BATCH }, (_, i) => vaultAddress(seed, start + i));
    const { value } = await rpc.getMultipleAccounts(addrs, { encoding: "base64" }).send();
    for (let i = 0; i < BATCH; i++) {
      const acct = value[i];
      if (acct && acct.owner === PROGRAM) {
        open.push({ index: start + i, address: addrs[i], lamports: acct.lamports });
        continue;
      }
      if (!(await used(addrs[i]))) return { open, fresh: start + i };
    }
  }
}

async function used(addr: Address): Promise<boolean> {
  try {
    return (await rpc.getSignaturesForAddress(addr, { limit: 1 }).send()).length > 0;
  } catch {
    return true; // unknown counts as used: never reopen a key we are unsure of
  }
}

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
  const [{ signedTransaction }] = await feature.signTransaction({ account, transaction: tx, chain: `solana:${CLUSTER}` });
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
