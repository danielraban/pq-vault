"use client";

import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { address, type Address } from "@solana/kit";
import { getWallets } from "@wallet-standard/app";
import type { Wallet, WalletAccount } from "@wallet-standard/base";
import { StandardConnect, type StandardConnectFeature } from "@wallet-standard/features";
import { SolanaSignTransaction } from "@solana/wallet-standard-features";
import * as chain from "@/lib/chain";
import * as store from "@/lib/seed";
import { Copy } from "@/components/copy";

type Phase = "loading" | "setup" | "locked" | "ready";
type Log = { label: string; sent?: chain.Sent; error?: string; at: Date };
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
      setLogs((l) => [{ label, sent: sent || undefined, at: new Date() }, ...l]);
    } catch (e) {
      setLogs((l) => [{ label, error: (e as Error).message, at: new Date() }, ...l]);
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

  if (phase === "loading") return <div className="card center-card shimmer">Loading signer…</div>;
  if (phase === "setup") return <Setup onDone={(s) => (setSeed(s), setPhase("ready"))} />;
  if (phase === "locked") return <Unlock onDone={(s) => (setSeed(s), setPhase("ready"))} onReset={() => (store.forgetSeed(), setPhase("setup"))} />;

  const total = vaults.reduce((a, v) => a + v.lamports, 0n);
  return (
    <div className="dash">
      <NavWallet wallet={wallet} onConnect={setWallet} />
      <div className="dash-main">
        <div className="summary card glow">
          <div>
            <span className="eyebrow">Total in vaults</span>
            <div className="big mono">
              {fmt(total)} <span>SOL</span>
            </div>
          </div>
          <div className="summary-meta">
            <span className="pill">{vaults.length} open</span>
            <span className="pill">next key #{fresh}</span>
            <button className="btn ghost sm" onClick={() => (setSeed(null), setPhase("locked"))}>
              Lock
            </button>
          </div>
        </div>
        {!wallet && <FeePayerHint />}
        {scanError && <p className="err card">{scanError}</p>}
        <div className="vault-grid">
          {vaults.map((v) => (
            <VaultCard key={v.address} vault={v} fresh={fresh} payer={wallet?.account.address} busy={busy} onSpend={(s) => spend(v, s)} />
          ))}
          <OpenCard index={fresh} busy={busy} connected={!!wallet} onOpen={open} />
        </div>
      </div>
      <aside className="card activity">
        <div className="row between">
          <h3>Activity</h3>
          <span className="eyebrow">{chain.CLUSTER}</span>
        </div>
        {logs.length === 0 && <p className="muted small">Transactions appear here with compute units and time to confirm.</p>}
        <ul className="log">
          {logs.map((l, i) => (
            <li key={i} className={l.error ? "bad" : "ok"}>
              <div className="log-head">
                <span className="log-dot" aria-hidden="true" />
                <span>{l.label}</span>
                <time className="muted mono">{l.at.toLocaleTimeString()}</time>
              </div>
              {l.error ? (
                <p className="err small">{l.error}</p>
              ) : l.sent ? (
                <div className="log-meta mono small">
                  <a href={chain.explorer(l.sent.signature)} target="_blank" rel="noreferrer">
                    {short(l.sent.signature)} ↗
                  </a>
                  <span>{l.sent.computeUnits?.toString() ?? "?"} CU</span>
                  <span>{l.sent.ms} ms</span>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      </aside>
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
  const [words] = useState(() => chain.seedToWords(seed));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const s = mode === "new" ? seed : chain.parseBackup(backup);
      await store.saveSeed(s, pass);
      onDone(s);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <form className="card center-card glow stack" onSubmit={submit}>
      <div className="tabs" role="tablist">
        <button type="button" role="tab" aria-selected={mode === "new"} className={mode === "new" ? "on" : ""} onClick={() => setMode("new")}>
          Create seed
        </button>
        <button type="button" role="tab" aria-selected={mode === "import"} className={mode === "import" ? "on" : ""} onClick={() => setMode("import")}>
          Restore
        </button>
      </div>
      {mode === "new" ? (
        <>
          <div>
            <span className="eyebrow">Step 1 · back it up</span>
            <p className="muted small">
              These 24 words control every vault you open. Write them down in order and keep them offline. Anyone with them can spend your
              vaults. They work only here, not in Phantom or Solflare.
            </p>
          </div>
          <div className="seed-grid mono" aria-label="Seed backup">
            {words.split(" ").map((w, i) => (
              <span key={i}>
                <i>{i + 1}</i>
                {w}
              </span>
            ))}
          </div>
          <div className="row">
            <Copy text={words} label="Copy words" />
          </div>
          <label className="check">
            <input name="saved" type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> I saved my seed somewhere safe
          </label>
        </>
      ) : (
        <label>
          <span className="eyebrow">Seed backup · 24 words (or 64 hex characters)</span>
          <textarea
            name="seed-backup"
            className="mono"
            rows={4}
            value={backup}
            onChange={(e) => setBackup(e.target.value)}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
        </label>
      )}
      <label>
        <span className="eyebrow">{mode === "new" ? "Step 2 · " : ""}Passphrase for this device</span>
        <input name="new-passphrase" type="password" value={pass} onChange={(e) => setPass(e.target.value)} autoComplete="new-password" placeholder="10+ characters" />
      </label>
      {error && <p className="err small">{error}</p>}
      <button className="btn primary wide" disabled={mode === "new" && !saved}>
        Continue
      </button>
    </form>
  );
}

function Unlock({ onDone, onReset }: { onDone: (seed: Uint8Array) => void; onReset: () => void }) {
  const [pass, setPass] = useState("");
  const [error, setError] = useState("");
  return (
    <form
      className="card center-card glow stack"
      onSubmit={async (e) => {
        e.preventDefault();
        try {
          onDone(await store.unlockSeed(pass));
        } catch (err) {
          setError((err as Error).message);
        }
      }}
    >
      <div>
        <span className="eyebrow">Locked</span>
        <h3>Unlock your vaults</h3>
      </div>
      <label>
        <span className="eyebrow">Passphrase</span>
        <input name="passphrase" type="password" value={pass} onChange={(e) => setPass(e.target.value)} autoComplete="current-password" />
      </label>
      {error && <p className="err small">{error}</p>}
      <button className="btn primary wide">Unlock</button>
      <button type="button" className="btn ghost wide" onClick={() => confirm("Remove the seed from this device? You need your backup to restore it.") && onReset()}>
        Use a different seed
      </button>
    </form>
  );
}

function useWallets() {
  const [wallets, setWallets] = useState<readonly Wallet[]>([]);
  useEffect(() => {
    const api = getWallets();
    const usable = () => setWallets(api.get().filter((w) => SolanaSignTransaction in w.features && StandardConnect in w.features));
    usable();
    return api.on("register", usable);
  }, []);
  return wallets;
}

/** Wallet control, portalled into the top nav (#nav-wallet in layout.tsx). */
function NavWallet({ wallet, onConnect }: { wallet: { account: WalletAccount } | null; onConnect: (w: { wallet: Wallet; account: WalletAccount }) => void }) {
  const wallets = useWallets();
  // Rendered only after the client has unlocked (never during prerender), so
  // the document exists here.
  const slot = document.getElementById("nav-wallet");
  if (!slot) return null;
  const connect = async (w: Wallet) => {
    const { accounts } = await (w.features as StandardConnectFeature)[StandardConnect].connect();
    if (accounts[0]) onConnect({ wallet: w, account: accounts[0] });
  };
  const body = wallet ? (
    <span className="btn connected wallet" title={wallet.account.address}>
      <span className="dot" aria-hidden="true" />
      {short(wallet.account.address)}
    </span>
  ) : wallets.length === 1 ? (
    <button className="btn primary wallet" onClick={() => connect(wallets[0])}>
      Connect {wallets[0].name}
    </button>
  ) : wallets.length > 1 ? (
    <details className="wallet wallet-pick">
      <summary className="btn primary">Connect wallet</summary>
      <div className="menu-panel">
        {wallets.map((w) => (
          <button key={w.name} className="btn" onClick={() => connect(w)}>
            {w.name}
          </button>
        ))}
      </div>
    </details>
  ) : (
    <a className="btn wallet" href="https://phantom.app/download" target="_blank" rel="noreferrer">
      Get a wallet
    </a>
  );
  return createPortal(body, slot);
}

function FeePayerHint() {
  return (
    <div className="card hint">
      <span className="eyebrow">Fee payer</span>
      <p className="small">
        Connect a Solana wallet (Phantom, Solflare, Backpack) set to <b>{chain.CLUSTER}</b> to pay network fees: 0.000005 SOL per transaction. It
        never controls vault funds.
      </p>
    </div>
  );
}

function OpenCard({ index, busy, connected, onOpen }: { index: number; busy: boolean; connected: boolean; onOpen: (sol: string) => void }) {
  const [sol, setSol] = useState("0.1");
  return (
    <form
      className="card vault-card open-card"
      onSubmit={(e) => {
        e.preventDefault();
        onOpen(sol);
      }}
    >
      <div className="row between">
        <span className="eyebrow">New vault · key #{index}</span>
        <span className="plus" aria-hidden="true">+</span>
      </div>
      <label>
        <span className="sr">SOL to deposit</span>
        <div className="amount">
          <input name="deposit" value={sol} onChange={(e) => setSol(e.target.value)} inputMode="decimal" aria-label="SOL to deposit" />
          <span className="mono">SOL</span>
        </div>
      </label>
      <button className="btn primary wide" disabled={busy || !connected}>
        {connected ? `Open vault #${index}` : "Connect a wallet first"}
      </button>
    </form>
  );
}

function VaultCard({ vault, fresh, payer, busy, onSpend }: { vault: chain.Vault; fresh: number; payer?: string; busy: boolean; onSpend: (s: Spend) => void }) {
  const [mode, setMode] = useState<"send" | "all">("send");
  const [amount, setAmount] = useState("");
  const [to, setTo] = useState("");
  const pending = store.reserved(vault.address);
  const target = (to || payer || "") as Address;
  return (
    <div className="card vault-card">
      <div className="row between">
        <span className="eyebrow">Vault #{vault.index}</span>
        <span className="addr-chip mono">
          {short(vault.address)} <Copy text={vault.address} label="Copy address" icon />
        </span>
      </div>
      <div className="big mono">
        {fmt(vault.lamports)} <span>SOL</span>
      </div>
      {pending ? (
        <div className="stack">
          <p className="warn small">Signed but not confirmed. Only the same request can be sent again.</p>
          <button className="btn primary wide" disabled={busy || !payer} onClick={() => onSpend(JSON.parse(pending))}>
            Retry
          </button>
        </div>
      ) : (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            onSpend(mode === "send" ? { op: "split", amount, to: target, refund: fresh } : { op: "close", to: target });
          }}
        >
          <div className="tabs sm" role="tablist">
            <button type="button" role="tab" aria-selected={mode === "send"} className={mode === "send" ? "on" : ""} onClick={() => setMode("send")}>
              Send
            </button>
            <button type="button" role="tab" aria-selected={mode === "all"} className={mode === "all" ? "on" : ""} onClick={() => setMode("all")}>
              Withdraw all
            </button>
          </div>
          {mode === "send" && (
            <div className="amount">
              <input name="amount" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" aria-label="SOL to send" />
              <span className="mono">SOL</span>
            </div>
          )}
          <input
            name="recipient"
            className="mono"
            placeholder={payer ? "To: your wallet (or paste an address)" : "Recipient address"}
            value={to}
            onChange={(e) => setTo(e.target.value)}
            spellCheck={false}
            aria-label="Recipient address"
          />
          <button className="btn primary wide" disabled={busy || !payer || !target || (mode === "send" && !amount)}>
            {!payer ? "Connect a wallet first" : mode === "send" ? "Send" : "Withdraw everything"}
          </button>
        </form>
      )}
    </div>
  );
}
