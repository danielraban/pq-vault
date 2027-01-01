const LAMPORTS = 1_000_000_000n;

export function toLamports(sol: string): bigint {
  const m = sol.trim().match(/^(\d+)(?:\.(\d{0,9}))?$/);
  if (!m) throw new Error("enter an amount like 0.25");
  return BigInt(m[1]) * LAMPORTS + BigInt((m[2] ?? "").padEnd(9, "0"));
}

export const fmt = (l: bigint) => `${l / LAMPORTS}.${(l % LAMPORTS).toString().padStart(9, "0")}`.replace(/\.?0+$/, "");
