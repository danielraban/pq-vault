import { defineConfig } from "@playwright/test";

// Tests the static export in out/ (run `npm run build` first), or a deployed
// site with BASE_URL=https://vault.daniel.london.
const local = "http://127.0.0.1:4173";

export default defineConfig({
  testDir: "e2e",
  testMatch: "*.e2e.ts",
  timeout: 300_000,
  reporter: "list",
  use: { baseURL: process.env.BASE_URL ?? local },
  webServer: process.env.BASE_URL ? undefined : { command: "python3 -m http.server 4173 --bind 127.0.0.1 -d out 2>/dev/null", url: local },
});
