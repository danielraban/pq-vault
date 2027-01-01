import Image from "next/image";
import emblem from "./emblem.webp";
import { SignatureFigure } from "./signature-figure";
import { VaultApp } from "./vault";

// Measured on devnet; see docs/WRITEUP.md section 4.
const stats = [
  { value: "35.7k", unit: "CU", label: "Compute per spend, 2.5% of a transaction's limit" },
  { value: "0.000005", unit: "SOL", label: "Base network fee per transaction" },
  { value: "849", unit: "bytes", label: "One-time signature, fits in one transaction" },
  { value: "15", unit: "KB", label: "On-chain program, built with Pinocchio" },
];

const steps = [
  {
    title: "One seed, many keys",
    body: "A 32-byte seed derives a new Winternitz key for every vault. Back it up as 24 words, and the app finds your vaults from the seed alone.",
  },
  {
    title: "Each key signs once",
    body: "A spend signs one exact amount and destination. The vault empties, and any change moves to a new vault with a new key.",
  },
  {
    title: "Spent vaults stay closed",
    body: "A spent vault becomes a permanent marker on-chain. It can never reopen, so a used key can never hold funds again.",
  },
];

const example = `// npm install @pq-vault/sdk@beta @solana/kit
import { createVaultClient } from "@pq-vault/sdk";
import { fileLedger, keypairPayer } from "@pq-vault/sdk/node";

const payer = await keypairPayer(keypairBytes);
const vaults = await createVaultClient({
  seed,
  ledger: fileLedger("./ledger"),
});

const { next: index } = await vaults.scan();
await vaults.open({ index, payer, lamports: 20_000_000n });

const { change } = await vaults.send({
  index, to, lamports: 5_000_000n, payer,
});
await vaults.withdraw({ index: change, to, payer });`;

export default function Home() {
  return (
    <>
      <header className="hero">
        <div className="wrap hero-inner">
          <div>
            <h1>Post-quantum vaults for SOL</h1>
            <p className="lead">
              Solana accounts rely on Ed25519, which a large quantum computer could break. These vaults move funds only on a hash-based
              one-time signature, checked on-chain.
            </p>
            <div className="cta">
              <a href="#app" className="btn primary">
                Open a vault
              </a>
              <a href="/sdk" className="btn">
                Build with the SDK
              </a>
            </div>
          </div>
          <Image className="emblem" src={emblem} alt="An open vault with the Solana logo inside" preload unoptimized />
        </div>
      </header>

      <section className="stats" aria-label="Measurements">
        <div className="wrap stats-grid">
          {stats.map((s) => (
            <div key={s.label}>
              <div className="stat-value mono">
                {s.value}
                <span>{s.unit}</span>
              </div>
              <div className="muted small">{s.label}</div>
            </div>
          ))}
        </div>
      </section>

      <section id="app" className="sec">
        <div className="wrap">
          <div className="sec-head">
            <h2>Your vaults</h2>
            <p className="lead">
              Your seed stays in this browser, encrypted with your passphrase. A connected wallet pays the fees and never controls vault
              funds.
            </p>
          </div>
          <VaultApp />
        </div>
      </section>

      <section id="how" className="sec">
        <div className="wrap">
          <div className="how-head">
            <div className="sec-head">
              <h2>How it works</h2>
              <p className="lead">
                Forging a signature means inverting Keccak-256, where the best known quantum attack gives only a square-root speedup. The{" "}
                <a href="/writeup">writeup</a> covers the scheme, the measurements and the security limits.
              </p>
            </div>
            <SignatureFigure />
          </div>
          <ol className="steps">
            {steps.map((s) => (
              <li key={s.title}>
                <h3>{s.title}</h3>
                <p className="muted">{s.body}</p>
              </li>
            ))}
          </ol>
        </div>
      </section>

      <section id="sdk" className="sec">
        <div className="wrap">
          <div className="sec-head">
            <h2>TypeScript SDK</h2>
            <p className="lead">Add post-quantum vaults to your own app, bot or backend. This site runs on the same package.</p>
          </div>
          <div className="sdk-grid">
            <div>
              <dl className="facts">
                <dt>Checks before it signs</dt>
                <dd>
                  Each request is checked against the ledger and the vault&apos;s on-chain history. A second, different request is refused.
                </dd>
                <dt>Safe to retry</dt>
                <dd>A spend that fails or times out can be sent again with the same signature.</dd>
                <dt>Browser and Node</dt>
                <dd>Works with Wallet Standard wallets or a keypair, with no bundler setup.</dd>
              </dl>
              <div className="row">
                <a href="/sdk" className="btn">
                  Read the SDK docs
                </a>
                <a href="https://www.npmjs.com/package/@pq-vault/sdk" className="btn">
                  View on npm
                </a>
              </div>
            </div>
            <figure className="code">
              <figcaption>Open, send and withdraw from Node</figcaption>
              <pre tabIndex={0}>
                <code>{example}</code>
              </pre>
            </figure>
          </div>
        </div>
      </section>
    </>
  );
}
