import { HeroChains } from "./hero-chains";
import { VaultApp } from "./vault";

// Measured on devnet; see docs/WRITEUP.md section 4.
const stats = [
  { value: "35.7k", unit: "CU", label: "per spend, 2.5% of a transaction" },
  { value: "0.000005", unit: "SOL", label: "network fee per transaction" },
  { value: "849", unit: "bytes", label: "one-time signature, fits one tx" },
  { value: "15", unit: "KB", label: "Pinocchio program, no Anchor" },
];

const steps = [
  {
    n: "01",
    title: "One seed, many keys",
    body: "A 32-byte seed derives a fresh Winternitz key for every vault. Back up one line of hex; the app finds your vaults from it alone.",
  },
  {
    n: "02",
    title: "Sign once, move on",
    body: "A spend signs exactly one amount and destination. The vault empties: change lands in a fresh vault with a new key.",
  },
  {
    n: "03",
    title: "Spent stays spent",
    body: "A spent vault becomes a tombstone that can never reopen, so a used key can never guard funds again.",
  },
];

export default function Home() {
  return (
    <>
      <header className="hero">
        <HeroChains />
        <div className="wrap hero-inner">
          <span className="eyebrow">Post-quantum · Solana</span>
          <h1>
            SOL a quantum computer <span className="grad">cannot take.</span>
          </h1>
          <p className="lead">
            Every vault is locked by a hash-based Winternitz one-time signature, not an Ed25519 key. Shor&apos;s algorithm breaks
            Ed25519. It does not break Keccak-256.
          </p>
          <div className="cta">
            <a href="#app" className="btn primary">
              Open a vault
            </a>
            <a href="/writeup" className="btn">
              Read the writeup
            </a>
          </div>
          <p className="badge">
            <span className="dot" aria-hidden="true" /> Live on devnet · unaudited · do not deposit real funds
          </p>
        </div>
      </header>

      <section className="stats" aria-label="Measured performance">
        <div className="wrap stats-grid">
          {stats.map((s) => (
            <div key={s.label} className="stat">
              <div className="stat-value mono">
                {s.value}
                <span>{s.unit}</span>
              </div>
              <div className="muted small">{s.label}</div>
            </div>
          ))}
        </div>
      </section>

      <section id="app" className="app-sec">
        <div className="wrap">
          <div className="sec-head">
            <div>
              <span className="eyebrow">App</span>
              <h2>Your vaults</h2>
            </div>
            <p className="lead">
              Keys live only in this browser, encrypted with your passphrase. A normal wallet pays the fee; it never controls vault
              funds.
            </p>
          </div>
          <VaultApp />
        </div>
      </section>

      <section id="how" className="how">
        <div className="wrap">
          <div className="sec-head">
            <div>
              <span className="eyebrow">How it works</span>
              <h2>Hash chains, not curves</h2>
            </div>
            <p className="lead">
              Forging a signature means inverting Keccak-256. Grover&apos;s algorithm only gives a square-root speedup there.{" "}
              <a href="/writeup">The full writeup</a> covers the scheme, every measurement and the security limits.
            </p>
          </div>
          <div className="steps">
            {steps.map((s) => (
              <article key={s.n} className="card step">
                <span className="step-n mono">{s.n}</span>
                <h3>{s.title}</h3>
                <p className="muted">{s.body}</p>
              </article>
            ))}
          </div>
          <p className="next-link">
            <a href="/roadmap" className="btn">
              What&apos;s next → Roadmap
            </a>
          </p>
        </div>
      </section>
    </>
  );
}
