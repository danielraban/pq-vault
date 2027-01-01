// The 32-byte seed that derives every one-time vault key, encrypted at rest
// with a passphrase (PBKDF2-SHA256 600k -> AES-256-GCM).

const SEED_KEY = "pq-vault/seed";
const ITERATIONS = 600_000;

const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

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
