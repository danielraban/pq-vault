import type { NextConfig } from "next";

// Fully static: HTML, JS and one WASM file served from the CDN. No server.
const nextConfig: NextConfig = {
  output: "export",
  // ../docs/WRITEUP.md renders at build time.
  outputFileTracingRoot: "..",
};

export default nextConfig;
