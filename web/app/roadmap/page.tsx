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
      { title: "TypeScript SDK", why: "For browsers and Node. On npm as @pq-vault/sdk, a beta for devnet.", status: "done" },
      { title: "Never sign twice", why: "A ledger plus verified chain history.", status: "done" },
      { title: "Code reviews", why: "Every round is in the writeup: what was found, what was fixed and what is still open. Not a substitute for an audit.", status: "done" },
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
      { title: "Verifiable build and CI smoke test", why: "solana-verify for the binary; a devnet open, split and close on every push.", status: "done" },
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
      { title: "WOTS-guarded upgrade authority", why: "For programs that must stay upgradeable without an Ed25519 key.", status: "planned" },
    ],
  },
];

const statusLabel: Record<Status, string> = { done: "Done", progress: "In progress", planned: "Planned" };

export default function Roadmap() {
  return (
    <section className="sec">
      <div className="wrap">
        <div className="sec-head">
          <h1>Roadmap</h1>
          <p className="lead">
            Listed in order, without dates. Nothing reaches mainnet before an independent audit and a permanently frozen program. The{" "}
            <a href="/writeup#10-mainnet-checklist">writeup</a> has the full mainnet checklist.
          </p>
        </div>
        {phases.map((p) => (
          <div key={p.id} className="phase">
            <div>
              <span className="eyebrow">{p.label}</span>
              <h2>{p.title}</h2>
            </div>
            <ul>
              {p.items.map((i) => (
                <li key={i.title}>
                  <strong>{i.title}</strong>
                  <span className={`status ${i.status}`}>{statusLabel[i.status]}</span>
                  <p className="muted small">{i.why}</p>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}
