// Node-only helpers: a ledger on disk and a fee payer from a keypair.
import { randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  createKeyPairFromBytes,
  getAddressFromPublicKey,
  getTransactionDecoder,
  getTransactionEncoder,
  partiallySignTransaction,
  type Address,
} from "@solana/kit";
import { parseRecord, type Ledger, type SpendRecord } from "./ledger.js";
import type { Payer } from "./payer.js";

/**
 * A ledger in directory `dir`, one file per vault. Keep it on a durable local
 * disk and back it up with the seed. Every process that uses the same seed
 * must share it.
 */
export function fileLedger(dir: string): Ledger {
  const path = (vault: Address) => join(dir, `${vault}.json`);
  const get = async (vault: Address): Promise<SpendRecord | undefined> => {
    let text: string;
    try {
      text = await readFile(path(vault), "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw e;
    }
    return parseRecord(text);
  };
  const sync = async (p: string) => {
    const f = await open(p, "r");
    try {
      await f.sync();
    } finally {
      await f.close();
    }
  };
  return {
    get,
    async putIfAbsent(vault, record) {
      const created = await mkdir(dir, { recursive: true, mode: 0o700 });
      // Write a complete file first, then link it into place: link fails if
      // the target exists, so one writer wins and nobody sees a partial file.
      const tmp = join(dir, `.${vault}.${randomUUID()}.tmp`);
      const f = await open(tmp, "wx", 0o600);
      try {
        try {
          await f.writeFile(JSON.stringify(record));
          await f.sync();
        } finally {
          await f.close();
        }
        await link(tmp, path(vault)).catch((e: NodeJS.ErrnoException) => {
          if (e.code !== "EEXIST") throw e;
        });
      } finally {
        await unlink(tmp);
      }
      // Windows cannot open a directory to sync it.
      if (process.platform !== "win32") {
        await sync(dir);
        // New directories are durable only once their parents are synced too.
        if (created) {
          const top = dirname(resolve(created));
          for (let p = dirname(resolve(dir)); ; p = dirname(p)) {
            await sync(p);
            if (p === top || p === dirname(p)) break;
          }
        }
      }
      const stored = await get(vault);
      if (!stored) throw new Error(`ledger record for ${vault} disappeared; refusing to sign`);
      return stored;
    },
  };
}

/** A fee payer from a 64-byte Solana keypair (the array in a CLI keypair file). */
export async function keypairPayer(bytes: Uint8Array): Promise<Payer> {
  const keys = await createKeyPairFromBytes(bytes);
  return {
    address: await getAddressFromPublicKey(keys.publicKey),
    async signTransaction(transaction) {
      const signed = await partiallySignTransaction([keys], getTransactionDecoder().decode(transaction));
      return new Uint8Array(getTransactionEncoder().encode(signed));
    },
  };
}
