import type { Metadata, Viewport } from "next";
import Image from "next/image";
import Link from "next/link";
import { IBM_Plex_Mono, IBM_Plex_Sans } from "next/font/google";
import "./globals.css";
import icon from "./icon.png";

const sans = IBM_Plex_Sans({ subsets: ["latin"], weight: ["400", "500", "600"], variable: "--font-sans" });
const mono = IBM_Plex_Mono({ subsets: ["latin"], weight: ["400", "500"], variable: "--font-mono" });

const PROGRAM = process.env.NEXT_PUBLIC_PROGRAM ?? "4ukQLsjHRwpygSiYqSoHobE9rTC9kokimZV1Wt2ANk5s";
const CLUSTER = process.env.NEXT_PUBLIC_CLUSTER ?? "devnet";

export const metadata: Metadata = {
  metadataBase: new URL("https://vault.daniel.london"),
  title: { default: "Quantum Vault: post-quantum vaults for SOL", template: "%s · Quantum Vault" },
  description:
    "Post-quantum vaults for SOL on Solana. Funds move only with a hash-based Winternitz one-time signature, verified on-chain in about 35,700 compute units.",
};

export const viewport: Viewport = { themeColor: "#0b0c14", width: "device-width", initialScale: 1 };

const links = [
  { href: "/#how", label: "How it works" },
  { href: "/sdk", label: "SDK" },
  { href: "/writeup", label: "Writeup" },
  { href: "/attack", label: "Security demos" },
  { href: "/roadmap", label: "Roadmap" },
  { href: "https://github.com/danielraban/pq-vault", label: "GitHub" },
];

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable}`}>
      <body>
        {CLUSTER !== "mainnet" && (
          <div className="notice">
            <p className="wrap">Devnet preview. Unaudited. Do not deposit real funds.</p>
          </div>
        )}
        <nav className="top">
          <div className="wrap">
            <Link href="/" className="brand">
              <Image src={icon} alt="" width={32} height={32} unoptimized />
              Quantum Vault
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
                Open app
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
                  Open app
                </Link>
              </div>
            </details>
          </div>
        </nav>
        <main>{children}</main>
        <footer className="foot">
          <div className="wrap">
            <div>
              <span className="eyebrow">Program on {CLUSTER}</span>
              <code className="addr">{PROGRAM}</code>
            </div>
            <div className="foot-links">
              {links.slice(1).map((l) => (
                <a key={l.href} href={l.href}>
                  {l.label}
                </a>
              ))}
              <a href="https://daniel.london">daniel.london</a>
            </div>
            <p className="muted small">Unaudited software. Not investment advice. MIT licence.</p>
          </div>
        </footer>
      </body>
    </html>
  );
}
