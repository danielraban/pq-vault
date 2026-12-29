// The 32-byte seed that derives every one-time vault key, encrypted at rest
// with a passphrase (PBKDF2-SHA256 600k -> AES-256-GCM), plus the signing
// ledger that stops a key from signing two different messages.

const SEED_KEY = "pq-vault/seed";
// One ledger per program: keys differ per program, and so do commitments.
const LEDGER_KEY = `pq-vault/ledger/${process.env.NEXT_PUBLIC_PROGRAM ?? "4ukQLsjHRwpygSiYqSoHobE9rTC9kokimZV1Wt2ANk5s"}`;
const ITERATIONS = 600_000;

const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export function fromHex(s: string): Uint8Array {
  const clean = s.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(clean)) throw new Error("backup must be 64 hex characters");
  return Uint8Array.from(clean.match(/../g)!, (h) => parseInt(h, 16));
}

async function aesKey(pass: string, salt: Uint8Array) {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(pass), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations: ITERATIONS },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export const hasSeed = () => localStorage.getItem(SEED_KEY) !== null;
export const newSeed = () => crypto.getRandomValues(new Uint8Array(32));

export async function saveSeed(seed: Uint8Array, pass: string) {
  if (pass.length < 10) throw new Error("use a passphrase of at least 10 characters");
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(pass, salt), seed as BufferSource));
  localStorage.setItem(SEED_KEY, JSON.stringify({ salt: b64(salt), iv: b64(iv), ct: b64(ct) }));
}

export async function unlockSeed(pass: string): Promise<Uint8Array> {
  const { salt, iv, ct } = JSON.parse(localStorage.getItem(SEED_KEY) ?? "null") ?? {};
  if (!ct) throw new Error("no seed on this device");
  try {
    const key = await aesKey(pass, unb64(salt));
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) as BufferSource }, key, unb64(ct) as BufferSource));
  } catch {
    throw new Error("wrong passphrase");
  }
}

/** Removes the encrypted seed. The ledger stays: if the same seed comes
 * back, its keys must still refuse to sign a second, different request. */
export const forgetSeed = () => localStorage.removeItem(SEED_KEY);

/**
 * Let the key of `vault` sign only `message`, ever. Recorded before
 * signing. Keyed by vault address, which is unique per seed, program and
 * index. The same message again is a safe retry (signing is
 * deterministic); a different one throws.
 */
export function reserve(vault: string, message: string) {
  const ledger: Record<string, string> = JSON.parse(localStorage.getItem(LEDGER_KEY) ?? "{}");
  const prior = ledger[vault];
  if (prior !== undefined && prior !== message) {
    throw new Error("this vault's key already signed a different request; refusing so it cannot be forged");
  }
  ledger[vault] = message;
  localStorage.setItem(LEDGER_KEY, JSON.stringify(ledger));
}

/** The message a vault's key committed to, if any (to resume an interrupted spend). */
export function reserved(vault: string): string | undefined {
  return JSON.parse(localStorage.getItem(LEDGER_KEY) ?? "{}")[vault];
}
