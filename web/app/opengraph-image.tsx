import { ImageResponse } from "next/og";

// Share card, rendered once at build time (static export).
export const dynamic = "force-static";
export const alt = "Quantum Vault: SOL a quantum computer cannot take";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default function OpenGraphImage() {
  // A strip of hash chains like the hero: one lit link per chain.
  const lit = [3, 9, 12, 5, 14, 7, 10, 2, 13, 8, 6, 11, 4, 15, 9, 7, 12, 3, 10, 6];
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          background: "radial-gradient(circle at 85% 20%, #2a1a55 0%, #0a0a0a 55%)",
          color: "#ecebe6",
          padding: 72,
          fontFamily: "sans-serif",
        }}
      >
        <div style={{ display: "flex", flexDirection: "column", justifyContent: "center", width: 700 }}>
          <div style={{ fontSize: 24, letterSpacing: 6, color: "#8a8a8a" }}>POST-QUANTUM · SOLANA</div>
          <div style={{ fontSize: 76, fontWeight: 700, lineHeight: 1.05, marginTop: 24 }}>SOL a quantum computer</div>
          <div style={{ fontSize: 76, fontWeight: 700, lineHeight: 1.05, color: "#3ef0ff" }}>cannot take.</div>
          <div style={{ fontSize: 28, color: "#8a8a8a", marginTop: 32 }}>Winternitz one-time signatures · 35.7k CU per spend</div>
          <div style={{ fontSize: 26, color: "#3ef0ff", marginTop: 40 }}>vault.daniel.london</div>
        </div>
        <div style={{ display: "flex", gap: 14, alignItems: "flex-end", marginLeft: 40 }}>
          {lit.map((l, i) => (
            <div key={i} style={{ display: "flex", flexDirection: "column-reverse", gap: 14 }}>
              {Array.from({ length: 16 }, (_, k) => (
                <div
                  key={k}
                  style={{
                    width: k === l ? 10 : 5,
                    height: k === l ? 10 : 5,
                    borderRadius: 10,
                    background: k === l ? "#3ef0ff" : k === 15 ? "#8b5cff" : "#3a3550",
                    boxShadow: k === l ? "0 0 16px #3ef0ff" : "none",
                  }}
                />
              ))}
            </div>
          ))}
        </div>
      </div>
    ),
    { ...size },
  );
}
