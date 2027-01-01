// The Winternitz signer: the WASM build of the repo's Rust `core` crate, the
// same code the CLI and the program's tests run. It is embedded as base64 so
// that Node and every bundler load it the same way.
import init, * as wasm from "./wasm/pq_vault_core.js";

let ready: Promise<void> | undefined;

/** Load the signer. `createVaultClient` does this for you; call it yourself
 * before the seed helpers or the raw builders. */
export function loadSigner(): Promise<void> {
  return (ready ??= (async () => {
    const { default: base64 } = await import("./wasm/bytes.js");
    await init({ module_or_path: Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)) });
  })().catch((e) => {
    ready = undefined; // let the next call try again
    throw e;
  }));
}

/** A new random 32-byte seed. It controls every vault it derives: back it up. */
export const newSeed = (): Uint8Array => crypto.getRandomValues(new Uint8Array(32));

/** The seed as 24 BIP39 words. They encode the seed itself and are not a
 * Phantom or Solflare phrase. Needs `loadSigner()`. */
export const seedToWords = (seed: Uint8Array): string => wasm.seed_to_words(seed);

/** Read a seed backup: 24 words or 64 hex characters. Throws on a typo that
 * breaks the checksum. Needs `loadSigner()`. */
export const parseBackup = (text: string): Uint8Array => wasm.parse_backup(text);

export { wasm };
