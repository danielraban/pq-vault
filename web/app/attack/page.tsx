"use client";

import { useEffect, useRef, useState } from "react";
import init, { gen_victim } from "@/lib/attack/pq_vault_attack.js";

const PUBKEY = 41;
const DIGEST = 32;
const SIG = 849;
const fmt = (n: number) => n.toLocaleString("en-US");
const sci = (n: number) => n.toExponential(1).replace("e+", " × 10^");

function spawn() {
  return new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
}

export default function Attack() {
  const [wasmReady, setWasmReady] = useState(false);
  const [loadError, setLoadError] = useState("");
  useEffect(() => {
    init()
      .then(() => setWasmReady(true))
      .catch((e) => setLoadError(`Could not load the attack engine: ${(e as Error).message}`));
  }, []);

  return (
    <section className="attack-sec">
      <div className="wrap">
        <div className="sec-head">
          <div>
            <span className="eyebrow">Break it yourself</span>
            <h1 className="roadmap-title">Try to crack it</h1>
          </div>
          <p className="lead">
            Everything here runs in your browser, in a worker, on the real scheme. The forgery is checked by the same verifier the
            on-chain program uses. Nothing is faked.
          </p>
        </div>
        {loadError && <p className="err card">{loadError}</p>}
        <div className="attack-grid">
          <Forgery ready={wasmReady} />
          <BruteForce ready={wasmReady} />
        </div>
        <Ed25519 />
      </div>
    </section>
  );
}

type ForgeState = { tried: number; ms: number; done: boolean; verified?: boolean; sig?: Uint8Array };

function Forgery({ ready }: { ready: boolean }) {
  const [reuses, setReuses] = useState(4);
  const [state, setState] = useState<ForgeState | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const worker = useRef<Worker | null>(null);
  useEffect(() => () => worker.current?.terminate(), []);

  const stop = () => {
    worker.current?.terminate();
    worker.current = null;
    setRunning(false);
  };

  const run = () => {
    let blob: Uint8Array;
    try {
      blob = gen_victim(reuses);
    } catch (e) {
      setError((e as Error).message);
      return;
    }
    const vk = blob.slice(0, PUBKEY);
    const target = blob.slice(PUBKEY, PUBKEY + DIGEST);
    const entry = DIGEST + SIG;
    const digests = new Uint8Array(reuses * DIGEST);
    const sigs = new Uint8Array(reuses * SIG);
    for (let i = 0; i < reuses; i++) {
      const base = PUBKEY + DIGEST + i * entry;
      digests.set(blob.subarray(base, base + DIGEST), i * DIGEST);
      sigs.set(blob.subarray(base + DIGEST, base + entry), i * SIG);
    }
    setError("");
    setState({ tried: 0, ms: 0, done: false });
    setRunning(true);
    worker.current?.terminate();
    const w = spawn();
    worker.current = w;
    w.onmessage = (e) => {
      setState(e.data);
      if (e.data.done) setRunning(false);
    };
    w.onerror = () => {
      setError("The worker failed. Reload the page and try again.");
      stop();
    };
    w.postMessage({ kind: "forge", vk, sigs, digests, target });
  };

  const rate = state && state.ms > 0 ? (state.tried / state.ms) * 1000 : 0;
  const sigHex = state?.sig ? Array.from(state.sig.slice(0, 24), (x) => x.toString(16).padStart(2, "0")).join("") : "";
  return (
    <div className="card attack-card">
      <span className="eyebrow">Attack 1 · key reuse</span>
      <h2>Forge a signature</h2>
      <p className="muted small">
        A careless user signs with one Winternitz key several times. From those signatures, forge a signature for a message the key{" "}
        <b>never signed</b> — then watch the genuine verifier accept it.
      </p>
      <label className="reuse">
        <span className="eyebrow">Times the key was reused: {reuses}</span>
        <input type="range" min={2} max={5} value={reuses} onChange={(e) => setReuses(Number(e.target.value))} disabled={running} />
      </label>
      {reuses === 3 && !running && (
        <p className="warn small">At 3 reuses the search is unpredictable: usually seconds, sometimes several minutes. You can stop it.</p>
      )}
      {reuses === 2 ? (
        <p className="warn small">
          Two signatures ≈ 3 × 10¹³ hashes — GPU-hours, not a browser demo. A real attacker can do it. Drag to 3 or more to run it live.
        </p>
      ) : running ? (
        <button className="btn wide" onClick={stop}>
          Stop
        </button>
      ) : (
        <button className="btn primary wide" onClick={run} disabled={!ready}>
          {`Reveal ${reuses} signatures and forge`}
        </button>
      )}
      {error && <p className="err small">{error}</p>}
      {state && (
        <div className="readout mono">
          <div className="row between">
            <span>salts tried</span>
            <strong>{fmt(state.tried)}</strong>
          </div>
          <div className="row between">
            <span>rate</span>
            <span>{rate ? `${(rate / 1e6).toFixed(2)}M/s` : "—"}</span>
          </div>
          {state.done &&
            (state.verified ? (
              <div className="verdict ok">
                ✓ Forged in {fmt(state.tried)} salts ({state.ms} ms). <b>Accepted by the real verifier.</b>
                <code className="forged">{sigHex}…</code>
              </div>
            ) : (
              <div className="verdict bad">Unexpected: the verifier rejected it.</div>
            ))}
        </div>
      )}
      <p className="muted small foot-note">
        The vault stops this with one-time keys: tombstones, a signing ledger, and chain history. <a href="/writeup">How →</a>
      </p>
    </div>
  );
}

type BruteState = { tried: number; ms: number; done: boolean; found?: number };
const BITS = [16, 20, 24, 28];

function BruteForce({ ready }: { ready: boolean }) {
  const [bits, setBits] = useState(24);
  const [state, setState] = useState<BruteState | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const worker = useRef<Worker | null>(null);
  useEffect(() => () => worker.current?.terminate(), []);

  const stop = () => {
    worker.current?.terminate();
    worker.current = null;
    setRunning(false);
  };

  const run = () => {
    setError("");
    setState({ tried: 0, ms: 0, done: false });
    setRunning(true);
    worker.current?.terminate();
    const w = spawn();
    worker.current = w;
    w.onmessage = (e) => {
      setState(e.data);
      if (e.data.done) setRunning(false);
    };
    w.onerror = () => {
      setError("The worker failed. Reload the page and try again.");
      stop();
    };
    w.postMessage({ kind: "brute", bits });
  };

  const rate = state && state.ms > 0 ? (state.tried / state.ms) * 1000 : 0;
  const years = (exp: number) => (rate ? sci(2 ** exp / rate / 3.15e7) : "—");
  return (
    <div className="card attack-card">
      <span className="eyebrow">Attack 2 · brute force</span>
      <h2>Invert the hash</h2>
      <p className="muted small">
        Find a preimage of a Keccak-256 truncated to a few bits, measure your machine&apos;s rate, then extrapolate to the real
        184-bit chain element and to a quantum computer&apos;s square-root speedup.
      </p>
      <div className="tabs sm bits" role="tablist">
        {BITS.map((b) => (
          <button key={b} role="tab" aria-selected={bits === b} className={bits === b ? "on" : ""} onClick={() => setBits(b)} disabled={running}>
            {b} bits
          </button>
        ))}
      </div>
      {running ? (
        <button className="btn wide" onClick={stop}>
          Stop
        </button>
      ) : (
        <button className="btn primary wide" onClick={run} disabled={!ready}>
          {`Brute-force ${bits} bits`}
        </button>
      )}
      {error && <p className="err small">{error}</p>}
      {state && (
        <div className="readout mono">
          <div className="row between">
            <span>hashes tried</span>
            <strong>{fmt(state.tried)}</strong>
          </div>
          <div className="row between">
            <span>rate</span>
            <span>{rate ? `${(rate / 1e6).toFixed(2)}M/s` : "—"}</span>
          </div>
          {state.done && (
            <>
              <div className="verdict ok">✓ Preimage found in {fmt(state.tried)} hashes ({state.ms} ms).</div>
              <table className="extrap">
                <tbody>
                  <tr>
                    <td>184-bit element (classical)</td>
                    <td>{years(184)} yr</td>
                  </tr>
                  <tr>
                    <td>Grover&apos;s √ (quantum)</td>
                    <td>{years(92)} yr</td>
                  </tr>
                  <tr>
                    <td className="muted">age of the universe</td>
                    <td className="muted">1.4 × 10^10 yr</td>
                  </tr>
                </tbody>
              </table>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function Ed25519() {
  return (
    <div className="card ed25519">
      <span className="eyebrow">Attack 3 · the real threat</span>
      <h2>Why Solana is exposed</h2>
      <div className="ed-grid">
        <p className="muted">
          A Solana address <b>is</b> an Ed25519 public key. Bitcoin and Ethereum hash the key and reveal it only when you spend;
          Solana shows it from the first lamport. Shor&apos;s algorithm on a large quantum computer recovers the private key from that
          public key in polynomial time — so every funded account is readable the day the machine exists.
        </p>
        <p className="muted">
          There is nothing to run here: Shor needs a fault-tolerant quantum computer, not a browser. The two demos above are the
          point — a hash-based signature reduces to inverting Keccak, and inverting Keccak is the &quot;heat death&quot; column, even
          with Grover. That is the whole reason the vault exists.
        </p>
      </div>
    </div>
  );
}
