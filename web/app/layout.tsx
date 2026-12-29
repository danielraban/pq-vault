import type { Metadata, Viewport } from "next";
import Link from "next/link";
import { IBM_Plex_Mono, Space_Grotesk, Unbounded } from "next/font/google";
import "./globals.css";

// Same families as the ~/coin sites: Space Grotesk body, Plex Mono labels and
// numbers, Unbounded for display headings only (not preloaded).
const sans = Space_Grotesk({ subsets: ["latin"], variable: "--font-sans" });
const mono = IBM_Plex_Mono({ subsets: ["latin"], weight: ["400", "500", "600"], variable: "--font-mono" });
const display = Unbounded({ subsets: ["latin"], weight: ["500", "700"], variable: "--font-display", preload: false });

const PROGRAM = process.env.NEXT_PUBLIC_PROGRAM ?? "4ukQLsjHRwpygSiYqSoHobE9rTC9kokimZV1Wt2ANk5s";
const CLUSTER = process.env.NEXT_PUBLIC_CLUSTER ?? "devnet";

export const metadata: Metadata = {
  metadataBase: new URL("https://vault.daniel.london"),
  title: { default: "Quantum Vault · post-quantum SOL on Solana", template: "%s · Quantum Vault" },
  description:
    "A post-quantum SOL vault on Solana. Funds move only with a hash-based Winternitz one-time signature, verified on-chain in about 35,700 compute units.",
};

export const viewport: Viewport = { themeColor: "#0a0a0a", width: "device-width", initialScale: 1 };

const links = [
  { href: "/#how", label: "How it works" },
  { href: "/writeup", label: "Writeup" },
  { href: "/roadmap", label: "Roadmap" },
  { href: "https://github.com/danielraban/pq-vault", label: "Source" },
  { href: "https://daniel.london", label: "daniel.london" },
];

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable} ${display.variable}`}>
      <body>
        <nav className="top">
          <div className="wrap">
            <Link href="/" className="brand">
              <span className="brand-mark" aria-hidden="true" />
              Quantum<span className="accent">Vault</span>
            </Link>
            <div className="links">
              {links.map((l) => (
                <a key={l.href} href={l.href}>
                  {l.label}
                </a>
              ))}
            </div>
            {/* The app portals its wallet button here once unlocked. */}
            <div id="nav-wallet" className="nav-wallet">
              <Link href="/#app" className="btn primary nav-cta">
                Launch app
              </Link>
            </div>
            <details className="menu">
              <summary aria-label="Menu">
                <span />
                <span />
                <span />
              </summary>
              <div className="menu-panel">
                {links.map((l) => (
                  <a key={l.href} href={l.href}>
                    {l.label}
                  </a>
                ))}
                <Link href="/#app" className="btn primary">
                  Launch app
                </Link>
              </div>
            </details>
          </div>
        </nav>
        <main>{children}</main>
        <footer className="foot">
          <div className="wrap">
            <div>
              <span className="eyebrow">Program · {CLUSTER}</span>
              <code className="mono addr">{PROGRAM}</code>
            </div>
            <div className="foot-links">
              <a href="/writeup">Writeup</a>
              <a href="/roadmap">Roadmap</a>
              <a href="https://github.com/danielraban/pq-vault">GitHub</a>
              <a href="https://daniel.london">daniel.london</a>
            </div>
            <p className="muted small">Unaudited. Devnet only. Not investment advice. MIT licence.</p>
          </div>
        </footer>
      </body>
    </html>
  );
}
