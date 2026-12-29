"use client";

import { useCallback, useEffect, useState } from "react";
import { address, type Address } from "@solana/kit";
import { getWallets } from "@wallet-standard/app";
import type { Wallet, WalletAccount } from "@wallet-standard/base";
import { StandardConnect, type StandardConnectFeature } from "@wallet-standard/features";
import { SolanaSignTransaction } from "@solana/wallet-standard-features";
import * as chain from "@/lib/chain";
import * as store from "@/lib/seed";

type Phase = "loading" | "setup" | "locked" | "ready";
type Log = { label: string; sent?: chain.Sent; error?: string };
/** What a key committed to sign, stored in the ledger before signing. */
type Spend = { op: "split"; amount: string; to: string; refund: number } | { op: "close"; to: string };

const LAMPORTS = 1_000_000_000n;
function toLamports(sol: string): bigint {
  const m = sol.trim().match(/^(\d+)(?:\.(\d{0,9}))?$/);
  if (!m) throw new Error("enter an amount like 0.25");
  return BigInt(m[1]) * LAMPORTS + BigInt((m[2] ?? "").padEnd(9, "0"));
}
const fmt = (l: bigint) => `${l / LAMPORTS}.${(l % LAMPORTS).toString().padStart(9, "0")}`.replace(/\.?0+$/, "");
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

export function VaultApp() {
  const [phase, setPhase] = useState<Phase>("loading");
  const [seed, setSeed] = useState<Uint8Array | null>(null);
  const [wallet, setWallet] = useState<{ wallet: Wallet; account: WalletAccount } | null>(null);
  const [vaults, setVaults] = useState<chain.Vault[]>([]);
  const [fresh, setFresh] = useState(0);
  const [logs, setLogs] = useState<Log[]>([]);
  const [busy, setBusy] = useState(false);
  const [scanError, setScanError] = useState("");

  useEffect(() => {
    chain.loadWasm().then(() => setPhase(store.hasSeed() ? "locked" : "setup"));
  }, []);

  const refresh = useCallback(async (s: Uint8Array) => {
    try {
      // An index whose key committed to a request but never landed is skipped.
      const r = await chain.scan(s, (i) => store.reserved(chain.vaultAddress(s, i)) !== undefined);
      setVaults(r.open);
      setFresh(r.fresh);
      setScanError("");
    } catch (e) {
      setScanError(`Could not load vaults: ${(e as Error).message}`);
    }
  }, []);

  useEffect(() => {
    if (seed) refresh(seed);
  }, [seed, refresh]);

  const run = async (label: string, fn: () => Promise<chain.Sent | void>) => {
    setBusy(true);
    try {
      const sent = await fn();
      setLogs((l) => [{ label, sent: sent || undefined }, ...l]);
    } catch (e) {
      setLogs((l) => [{ label, error: (e as Error).message }, ...l]);
    } finally {
      setBusy(false);
      if (seed) refresh(seed);
    }
  };

  const payer = () => {
    if (!wallet) throw new Error("connect a wallet to pay fees");
    return address(wallet.account.address);
  };

  const open = (sol: string) =>
    run(`open vault ${fresh} with ${sol} SOL`, async () => {
      const lamports = toLamports(sol);
      const p = payer();
      const ixs = [chain.openIx(seed!, fresh, p)];
      if (lamports > 0n) ixs.push(chain.transferIx(p, chain.vaultAddress(seed!, fresh), lamports));
      return chain.send(wallet!.wallet, wallet!.account, chain.OPEN_CU, ixs);
    });

  /**
   * Check a spend fully, then commit the key to it (ledger and chain
   * history must agree), then sign and send. Nothing is recorded or signed
   * for a request the program would reject, since a failed transaction
   * still makes its signature public.
   */
  const spend = (v: chain.Vault, s: Spend) =>
    run(s.op === "split" ? `send ${s.amount} SOL from vault ${v.index} to ${short(s.to)}` : `close vault ${v.index} to ${short(s.to)}`, async () => {
      const p = payer();
      const to = address(s.to);
      const refundAddr = s.op === "split" ? chain.vaultAddress(seed!, s.refund) : null;
      const amount = s.op === "split" ? toLamports(s.amount) : v.lamports;
      if (amount <= 0n) throw new Error("amount must be more than 0");
      if (amount > v.lamports) throw new Error(`vault ${v.index} holds ${fmt(v.lamports)} SOL`);
      if (to === v.address || to === refundAddr) throw new Error("recipient cannot be the vault or its refund vault");
      const { value: toAcct } = await chain.rpc.getAccountInfo(to, { encoding: "base64" }).send();
      if (toAcct?.executable) throw new Error(`${short(to)} is a program; SOL sent there is lost`);
      const minNew = await chain.newAccountRent();
      if (!toAcct && amount < minNew) throw new Error(`${short(to)} is a new account and needs at least ${fmt(minNew)} SOL`);

      const message = JSON.stringify(s);
      const prior = store.reserved(v.address);
      if (prior !== undefined && prior !== message) throw new Error("this vault's key already signed a different request");
      const digest = chain.requestDigest(v.address, s.op === "close", amount, to, refundAddr);
      if ((await chain.signedOnChain(seed!, v.index)).some((d) => d !== digest)) {
        throw new Error("this vault's key signed a different request on-chain; refusing so it cannot be forged");
      }
      store.reserve(v.address, message);

      if (s.op === "close") return chain.send(wallet!.wallet, wallet!.account, chain.SPEND_CU, [chain.closeIx(seed!, v.index, to)]);
      // Open the refund vault in its own tx so the spend fits in 1232 bytes.
      if (!vaults.some((x) => x.address === refundAddr)) {
        await chain.send(wallet!.wallet, wallet!.account, chain.OPEN_CU, [chain.openIx(seed!, s.refund, p)]);
      }
      return chain.send(wallet!.wallet, wallet!.account, chain.SPEND_CU, [chain.splitIx(seed!, v.index, amount, to, s.refund)]);
    });

  if (phase === "loading") return <p className="muted">Loading…</p>;
  if (phase === "setup") return <Setup onDone={(s) => (setSeed(s), setPhase("ready"))} />;
  if (phase === "locked") return <Unlock onDone={(s) => (setSeed(s), setPhase("ready"))} onReset={() => (store.forgetSeed(), setPhase("setup"))} />;

  return (
    <div className="stack">
      <WalletBar wallet={wallet} onConnect={setWallet} />
      <section className="card">
        <h2>Vaults</h2>
        {scanError && <p className="err">{scanError}</p>}
        {vaults.length === 0 && !scanError && <p className="muted">No open vaults.</p>}
        {vaults.map((v) => (
          <VaultRow key={v.address} vault={v} fresh={fresh} payer={wallet?.account.address} busy={busy} onSpend={(s) => spend(v, s)} />
        ))}
        <OpenForm index={fresh} busy={busy || !wallet} onOpen={open} />
      </section>
      <section className="card">
        <h2>Activity</h2>
        {logs.length === 0 && <p className="muted">Transactions show here with compute units and time to confirm.</p>}
        <ul className="log">
          {logs.map((l, i) => (
            <li key={i} className={l.error ? "err" : ""}>
              {l.label}:{" "}
              {l.error ??
                (l.sent ? (
                  <>
                    <a href={chain.explorer(l.sent.signature)} target="_blank" rel="noreferrer">
                      {short(l.sent.signature)}
                    </a>{" "}
                    · {l.sent.computeUnits?.toString() ?? "?"} CU · confirmed in {l.sent.ms} ms
                  </>
                ) : (
                  "done"
                ))}
            </li>
          ))}
        </ul>
      </section>
      <p className="muted small">
        Program <code>{chain.PROGRAM}</code> on {chain.CLUSTER}.{" "}
        <button className="link" onClick={() => (setSeed(null), setPhase("locked"))}>
          Lock
        </button>
      </p>
    </div>
  );
}

function Setup({ onDone }: { onDone: (seed: Uint8Array) => void }) {
  const [mode, setMode] = useState<"new" | "import">("new");
  const [seed] = useState(store.newSeed);
  const [backup, setBackup] = useState("");
  const [saved, setSaved] = useState(false);
  const [pass, setPass] = useState("");
  const [error, setError] = useState("");

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const s = mode === "new" ? seed : store.fromHex(backup);
      await store.saveSeed(s, pass);
      onDone(s);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <form className="card stack" onSubmit={submit}>
      <div className="tabs">
        <button type="button" className={mode === "new" ? "on" : ""} onClick={() => setMode("new")}>
          New seed
        </button>
        <button type="button" className={mode === "import" ? "on" : ""} onClick={() => setMode("import")}>
          Restore
        </button>
      </div>
      {mode === "new" ? (
        <>
          <p>This seed controls every vault you open. Write it down and keep it offline. Anyone with it can spend your vaults.</p>
          <code className="seed">{store.toHex(seed)}</code>
          <label className="check">
            <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> I saved my seed
          </label>
        </>
      ) : (
        <label>
          Seed backup (64 hex characters)
          <input value={backup} onChange={(e) => setBackup(e.target.value)} autoComplete="off" spellCheck={false} />
        </label>
      )}
      <label>
        Passphrase for this device
        <input type="password" value={pass} onChange={(e) => setPass(e.target.value)} autoComplete="new-password" />
      </label>
      {error && <p className="err">{error}</p>}
      <button disabled={mode === "new" && !saved}>Continue</button>
    </form>
  );
}

function Unlock({ onDone, onReset }: { onDone: (seed: Uint8Array) => void; onReset: () => void }) {
  const [pass, setPass] = useState("");
  const [error, setError] = useState("");
  return (
    <form
      className="card stack"
      onSubmit={async (e) => {
        e.preventDefault();
        try {
          onDone(await store.unlockSeed(pass));
        } catch (err) {
          setError((err as Error).message);
        }
      }}
    >
      <label>
        Passphrase
        <input type="password" value={pass} onChange={(e) => setPass(e.target.value)} autoFocus autoComplete="current-password" />
      </label>
      {error && <p className="err">{error}</p>}
      <button>Unlock</button>
      <button type="button" className="link" onClick={() => confirm("Remove the seed from this device? You need your backup to restore it.") && onReset()}>
        Use a different seed
      </button>
    </form>
  );
}

function WalletBar({ wallet, onConnect }: { wallet: { account: WalletAccount } | null; onConnect: (w: { wallet: Wallet; account: WalletAccount }) => void }) {
  const [wallets, setWallets] = useState<readonly Wallet[]>([]);
  useEffect(() => {
    const api = getWallets();
    const usable = () => setWallets(api.get().filter((w) => SolanaSignTransaction in w.features && StandardConnect in w.features));
    usable();
    return api.on("register", usable);
  }, []);

  if (wallet) return <p className="card">Fee payer: <code>{wallet.account.address}</code></p>;
  return (
    <section className="card">
      <h2>Fee payer</h2>
      <p className="muted">A normal wallet pays network fees only (0.000005 SOL a transaction). It never controls vault funds.</p>
      {wallets.length === 0 && <p className="muted">No Solana wallet found. Install Phantom, Solflare or Backpack and switch it to {chain.CLUSTER}.</p>}
      <div className="row">
        {wallets.map((w) => (
          <button
            key={w.name}
            onClick={async () => {
              const { accounts } = await (w.features as StandardConnectFeature)[StandardConnect].connect();
              if (accounts[0]) onConnect({ wallet: w, account: accounts[0] });
            }}
          >
            {w.name}
          </button>
        ))}
      </div>
    </section>
  );
}

function OpenForm({ index, busy, onOpen }: { index: number; busy: boolean; onOpen: (sol: string) => void }) {
  const [sol, setSol] = useState("0.1");
  return (
    <form
      className="row"
      onSubmit={(e) => {
        e.preventDefault();
        onOpen(sol);
      }}
    >
      <input value={sol} onChange={(e) => setSol(e.target.value)} inputMode="decimal" aria-label="SOL to deposit" />
      <button disabled={busy}>Open vault {index}</button>
    </form>
  );
}

function VaultRow({ vault, fresh, payer, busy, onSpend }: { vault: chain.Vault; fresh: number; payer?: string; busy: boolean; onSpend: (s: Spend) => void }) {
  const [amount, setAmount] = useState("");
  const [to, setTo] = useState("");
  const pending = store.reserved(vault.address);
  const target = (to || payer || "") as Address;
  return (
    <div className="vault">
      <div className="row between">
        <span>
          #{vault.index} <code>{short(vault.address)}</code>
        </span>
        <strong>{fmt(vault.lamports)} SOL</strong>
      </div>
      {pending ? (
        <div className="row">
          <span className="muted">Signed but not confirmed.</span>
          <button disabled={busy || !payer} onClick={() => onSpend(JSON.parse(pending))}>
            Retry
          </button>
        </div>
      ) : (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            onSpend(amount ? { op: "split", amount, to: target, refund: fresh } : { op: "close", to: target });
          }}
        >
          <input placeholder="SOL (empty: all)" value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" />
          <input placeholder={payer ? "to (default: your wallet)" : "to address"} value={to} onChange={(e) => setTo(e.target.value)} spellCheck={false} />
          <button disabled={busy || !payer || !target}>{amount ? "Send" : "Withdraw all"}</button>
        </form>
      )}
    </div>
  );
}
