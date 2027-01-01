// The ledger: what each one-time key has committed to sign. Two different
// signatures from one key let anyone forge a spend, so the client records the
// single request a key may sign before it signs. Losing the ledger weakens
// that protection, so there is no in-memory version.
import { address, type Address } from "@solana/kit";
import { DEVNET } from "./chain.js";

/** The one request a vault's key may sign. `lamports` is a decimal string. */
export type SpendRecord =
  | { op: "split"; lamports: string; to: Address; refund: number }
  | { op: "close"; to: Address };

export interface Ledger {
  /** The record stored for `vault`. Throw if it exists but cannot be read. */
  get(vault: Address): Promise<SpendRecord | undefined>;
  /**
   * Store `record` only if `vault` has none, as one atomic step across every
   * process or tab that shares the ledger, and return what is stored
   * afterwards. It must be durable when the promise resolves. Never
   * overwrite or delete a record.
   */
  putIfAbsent(vault: Address, record: SpendRecord): Promise<SpendRecord>;
}

/** Read a stored record. Throws on anything malformed, so that a damaged
 * ledger stops a spend instead of looking empty. */
export function parseRecord(text: string): SpendRecord {
  const r = JSON.parse(text) as Record<string, unknown> | null;
  if (r && typeof r.to === "string") {
    const to = address(r.to);
    if (r.op === "close") return { op: "close", to };
    if (r.op === "split" && typeof r.lamports === "string" && /^\d+$/.test(r.lamports) && Number.isInteger(r.refund)) {
      return { op: "split", lamports: r.lamports, to, refund: r.refund as number };
    }
  }
  throw new Error("corrupt ledger record; refusing to sign");
}

/** A ledger in the browser's localStorage, safe across tabs (Web Locks).
 * Clearing site data deletes it. Its lock is named `key`: take that lock
 * before you write the item yourself. */
export function localStorageLedger(key = `pq-vault/ledger/${DEVNET.programId}`): Ledger {
  const all = (): Record<string, string> => JSON.parse(localStorage.getItem(key) ?? "{}");
  const read = (vault: Address) => {
    const text = all()[vault];
    return text === undefined ? undefined : parseRecord(text);
  };
  return {
    get: async (vault) => read(vault),
    putIfAbsent: (vault, record) =>
      navigator.locks.request(key, () => {
        const prior = read(vault);
        if (prior) return prior;
        localStorage.setItem(key, JSON.stringify({ ...all(), [vault]: JSON.stringify(record) }));
        return record;
      }),
  };
}
