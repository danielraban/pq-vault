import type { Metadata, Viewport } from "next";
import Link from "next/link";
import "./globals.css";

export const metadata: Metadata = {
  metadataBase: new URL("https://vault.daniel.london"),
  title: { default: "Quantum Vault", template: "%s · Quantum Vault" },
  description:
    "A post-quantum SOL vault on Solana. Funds move only with a hash-based Winternitz one-time signature, verified on-chain in about 35,000 compute units.",
};

export const viewport: Viewport = { themeColor: "#0b0d10" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header className="top">
          <Link href="/" className="brand">
            Quantum Vault
          </Link>
          <nav>
            <Link href="/writeup">Writeup</Link>
            <a href="https://github.com/danielraban/pq-vault">Source</a>
            <a href="https://daniel.london">daniel.london</a>
          </nav>
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}
