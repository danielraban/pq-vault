import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Roadmap",
  description: "What is done, what is next and what comes later for Quantum Vault, the post-quantum SOL vault on Solana.",
};

type Status = "done" | "progress" | "planned";
type Item = { title: string; why: string; status: Status };

const phases: { id: string; label: string; title: string; items: Item[] }[] = [
  {
    id: "now",
    label: "Now",
    title: "Live on devnet",
    items: [
      { title: "Winternitz vault program", why: "Pinocchio, solana-winternitz 0.3, 15 KB, ~35.7k CU per spend.", status: "done" },
      { title: "Spent vaults become tombstones", why: "A used key can never be reopened or guard funds again.", status: "done" },
      { title: "CLI and web app", why: "Same Rust signing code natively and in the browser via WASM.", status: "done" },
      { title: "Never sign twice", why: "Ledger plus verified chain history; spam cannot lock a vault.", status: "done" },
      { title: "Three review rounds", why: "15 findings, each fixed and re-tested on devnet.", status: "done" },
      { title: "Writeup and responsive UI", why: "Every design choice, measurement and limit, in public.", status: "done" },
    ],
  },
  {
    id: "next",
    label: "Next",
    title: "Prove it",
    items: [
      { title: "Wallet end-to-end test", why: "Open, send and withdraw with Phantom, then an automated browser test on devnet.", status: "progress" },
      { title: "Independent security audit", why: "Program, interface and client crates, including key derivation.", status: "planned" },
      { title: "Retry-safe keys (XMSS)", why: "solana-xmss gives 256 signatures per key, so a failed tx never strands a vault.", status: "planned" },
      { title: "Mnemonic backup", why: "24 BIP39 words instead of 64 hex characters.", status: "done" },
      { title: "Verifiable build and CI smoke test", why: "solana-verify for the binary; a devnet open, split and close on every push.", status: "progress" },
    ],
  },
  {
    id: "later",
    label: "Later",
    title: "Mainnet and beyond",
    items: [
      { title: "Frozen mainnet deploy", why: "Upgrade authority burned with --final; small amounts first.", status: "planned" },
      { title: "Offline and hardware signing", why: "Keep the seed off the internet entirely.", status: "planned" },
      { title: "SPL token vaults", why: "Post-quantum custody for tokens, not just SOL.", status: "planned" },
      { title: "TypeScript SDK", why: "So other apps can hold funds in post-quantum vaults.", status: "planned" },
      { title: "WOTS-guarded upgrade authority", why: "For programs that must stay upgradeable without an Ed25519 key.", status: "planned" },
    ],
  },
];

const statusLabel: Record<Status, string> = { done: "Done", progress: "In progress", planned: "Planned" };

export default function Roadmap() {
  return (
    <section className="roadmap-sec">
      <div className="wrap">
        <div className="sec-head">
          <div>
            <span className="eyebrow">Roadmap</span>
            <h1 className="roadmap-title">From devnet to frozen mainnet</h1>
          </div>
          <p className="lead">
            No dates, just order. Nothing reaches mainnet before an independent audit and a burned upgrade authority. The{" "}
            <a href="/writeup">writeup</a> has the full mainnet checklist.
          </p>
        </div>
        <div className="roadmap">
          {phases.map((p) => (
            <div key={p.id} className={`card phase phase-${p.id}`}>
              <span className="eyebrow">{p.label}</span>
              <h2>{p.title}</h2>
              <ul>
                {p.items.map((i) => (
                  <li key={i.title} className={`item ${i.status}`}>
                    <span className="mark" aria-hidden="true">
                      {i.status === "done" ? "✓" : i.status === "progress" ? "◐" : "○"}
                    </span>
                    <div>
                      <div className="item-head">
                        <strong>{i.title}</strong>
                        <span className={`pill ${i.status}`}>{statusLabel[i.status]}</span>
                      </div>
                      <p className="muted small">{i.why}</p>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
