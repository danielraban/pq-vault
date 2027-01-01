// The embedded WASM build must produce the same bytes as native Rust
// (core/src/lib.rs `vector` test writes and checks the same vector).
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { getAddressDecoder, getAddressEncoder, address } from "@solana/kit";
import { loadSigner, parseBackup, seedToWords, wasm } from "../src/signer.js";

await loadSigner();

test("seed backup round-trips through words and hex", () => {
  const seed = Uint8Array.from({ length: 32 }, (_, i) => i * 7);
  expect(seedToWords(new Uint8Array(32))).toBe("abandon ".repeat(23) + "art");
  expect(parseBackup(seedToWords(seed))).toEqual(seed);
  expect(parseBackup(Buffer.from(seed).toString("hex"))).toEqual(seed);
  expect(() => parseBackup("abandon ".repeat(24))).toThrow(/checksum/);
});

test("wasm matches native vector", () => {
  const [vault, bump, data] = readFileSync(new URL("../../core/vector.txt", import.meta.url), "utf8").trim().split(" ");
  const program = getAddressEncoder().encode(address("4ukQLsjHRwpygSiYqSoHobE9rTC9kokimZV1Wt2ANk5s")) as Uint8Array;
  const seed = new Uint8Array(32).fill(1);
  const out = wasm.vault_for(seed, 0, program);
  expect(getAddressDecoder().decode(out.subarray(41, 73))).toBe(vault);
  expect(out[73]).toBe(Number(bump));
  const split = wasm.split_data(seed, 0, program, 5n, new Uint8Array(32).fill(2), new Uint8Array(32).fill(3));
  expect(Buffer.from(split).toString("hex")).toBe(data);
});
