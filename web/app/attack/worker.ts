/// <reference lib="webworker" />
// Runs the forge and brute-force loops off the main thread so the page stays
// responsive. All crypto is the WASM build of pq-vault-attack; the forgery is
// confirmed with the genuine verifier before it is reported done.
import init, { Bruter, Forger, verify } from "@/lib/attack/pq_vault_attack.js";

type ForgeMsg = { kind: "forge"; vk: Uint8Array; sigs: Uint8Array; digests: Uint8Array; target: Uint8Array };
type BruteMsg = { kind: "brute"; bits: number };
type In = ForgeMsg | BruteMsg;

const ready = init();
const BATCH = 400_000;

self.onmessage = async (e: MessageEvent<In>) => {
  await ready;
  const start = performance.now();
  if (e.data.kind === "forge") {
    const { vk, sigs, digests, target } = e.data;
    const forger = new Forger(vk, sigs, digests, target, Math.floor(Math.random() * 1e15));
    for (;;) {
      const sig = forger.step(BATCH);
      const tried = forger.tried();
      if (sig.length > 0) {
        const ok = verify(vk, target, sig);
        postMessage({ done: true, tried, ms: Math.round(performance.now() - start), sig, verified: ok });
        return;
      }
      postMessage({ done: false, tried, ms: Math.round(performance.now() - start) });
    }
  } else {
    const secret = crypto.getRandomValues(new Uint8Array(16));
    const bruter = new Bruter(e.data.bits, secret, 0);
    for (;;) {
      const found = bruter.step(BATCH);
      const tried = bruter.tried();
      if (found >= 0) {
        postMessage({ done: true, tried, ms: Math.round(performance.now() - start), found });
        return;
      }
      postMessage({ done: false, tried, ms: Math.round(performance.now() - start) });
    }
  }
};
