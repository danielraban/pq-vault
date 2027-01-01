import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ImageResponse } from "next/og";

// Share card, rendered once at build time (static export).
export const dynamic = "force-static";
export const alt = "Quantum Vault: post-quantum vaults for SOL";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default async function OpenGraphImage() {
  const emblem = await readFile(join(process.cwd(), "app/emblem-card.png"), "base64");
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          background: "#0b0c14",
          color: "#eceef6",
          padding: 72,
          fontFamily: "sans-serif",
        }}
      >
        <div style={{ display: "flex", flexDirection: "column", width: 560 }}>
          <div style={{ fontSize: 30, color: "#a997ff" }}>Quantum Vault</div>
          <div style={{ fontSize: 68, fontWeight: 700, lineHeight: 1.08, marginTop: 24 }}>Post-quantum vaults for SOL</div>
          <div style={{ fontSize: 27, lineHeight: 1.4, color: "#9ba1b9", marginTop: 28 }}>
            Hash-based one-time signatures, verified on Solana in 35.7k compute units.
          </div>
          <div style={{ fontSize: 25, color: "#34dba5", marginTop: 40 }}>vault.daniel.london</div>
        </div>
        <img src={`data:image/png;base64,${emblem}`} width={430} height={420} alt="" />
      </div>
    ),
    { ...size },
  );
}
