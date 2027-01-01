// The real web flow on devnet: open, send, withdraw, then restore from the
// 24 words. Each run locks about 0.0024 devnet SOL in two tombstones.
//
// The fee payer is E2E_PAYER (a Solana keypair JSON array) or
// ../.keys/ci-payer.json. It signs here in Node; the page gets only the
// public key and signatures, as with a real wallet extension.
import { createPrivateKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { getAddressDecoder } from "@solana/kit";

const PASS = "e2e passphrase";
const CONFIRM = { timeout: 90_000 };

function loadPayer() {
  const json = process.env.E2E_PAYER || readFileSync("../.keys/ci-payer.json", "utf8");
  const bytes = Buffer.from(JSON.parse(json));
  if (bytes.length !== 64) throw new Error("payer must be a 64-byte Solana keypair");
  // PKCS#8 header for a raw Ed25519 seed.
  const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), bytes.subarray(0, 32)]);
  return { key: createPrivateKey({ key: der, format: "der", type: "pkcs8" }), publicKey: bytes.subarray(32) };
}

/** Register a Wallet Standard wallet named "E2E" before the app loads. */
async function installWallet(page: Page) {
  const { key, publicKey } = loadPayer();
  await page.exposeFunction("e2eSign", (wire: number[]) => {
    const tx = Buffer.from(wire);
    // One signature slot (the fee payer), then the message.
    if (tx[0] !== 1) throw new Error(`expected 1 signer, got ${tx[0]}`);
    sign(null, tx.subarray(65), key).copy(tx, 1);
    return [...tx];
  });
  await page.addInitScript(
    ({ address, publicKey }) => {
      const features = ["solana:signTransaction"];
      const chains = ["solana:devnet"];
      const account = { address, publicKey: Uint8Array.from(publicKey), chains, features };
      const signer = (window as unknown as { e2eSign: (w: number[]) => Promise<number[]> }).e2eSign;
      const wallet = {
        version: "1.0.0",
        name: "E2E",
        icon: "data:image/svg+xml;base64,",
        chains,
        accounts: [account],
        features: {
          "standard:connect": { version: "1.0.0", connect: async () => ({ accounts: [account] }) },
          "solana:signTransaction": {
            version: "1.0.0",
            supportedTransactionVersions: ["legacy", 0],
            signTransaction: async ({ transaction }: { transaction: Uint8Array }) => [
              { signedTransaction: Uint8Array.from(await signer([...transaction])) },
            ],
          },
        },
      };
      type Api = { register: (w: unknown) => void };
      const register = (api: Api) => api.register(wallet);
      window.addEventListener("wallet-standard:app-ready", (e) => register((e as CustomEvent<Api>).detail));
      window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: register }));
    },
    { address: getAddressDecoder().decode(publicKey), publicKey: [...publicKey] },
  );
}

/** Wait for the activity entry of a transaction and require success. */
async function landed(page: Page, label: string) {
  const entry = page.locator(".log li").filter({ hasText: label });
  await expect(entry).toBeVisible(CONFIRM);
  expect(await entry.locator(".err").allTextContents(), label).toEqual([]);
  console.log(`${label}: ${await entry.locator("a").getAttribute("href")} ${await entry.locator(".log-meta").innerText()}`);
}

test("open, send, withdraw and restore on devnet", async ({ page, browser }) => {
  await installWallet(page);
  await page.goto("/");

  const cells = page.locator(".seed-grid span");
  await expect(cells).toHaveCount(24); // waits for the WASM signer
  const words = (await cells.allInnerTexts()).map((t) => t.replace(/^\d+\s*/, "").trim());
  await page.locator("[name=saved]").check();
  await page.locator("[name=new-passphrase]").fill(PASS);
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Connect E2E" }).click();

  const vault = (i: number) => page.locator(".vault-card:not(.open-card)").filter({ hasText: `Vault #${i}` });

  await page.locator("[name=deposit]").fill("0.02");
  await page.getByRole("button", { name: "Open vault #0" }).click();
  await landed(page, "open vault 0");
  await expect(vault(0).locator(".big")).toHaveText("0.02 SOL");

  // An empty recipient means the connected wallet.
  await vault(0).locator("[name=amount]").fill("0.005");
  await vault(0).getByRole("button", { name: "Send", exact: true }).click();
  await landed(page, "send 0.005 SOL from vault 0");
  await expect(vault(1).locator(".big")).toHaveText("0.015 SOL");
  await expect(vault(0)).toHaveCount(0);

  await vault(1).getByRole("tab", { name: "Withdraw all" }).click();
  await vault(1).getByRole("button", { name: "Withdraw everything" }).click();
  await landed(page, "close vault 1");
  await expect(page.locator(".summary-meta")).toContainText("0 open");
  await expect(page.locator(".summary-meta")).toContainText("next key #2");

  // A new device, with only the words, must find the same state on-chain.
  const device = await browser.newPage();
  await device.goto("/");
  await device.getByRole("tab", { name: "Restore" }).click();
  await device.locator("[name=seed-backup]").fill(words.join("\n"));
  await device.locator("[name=new-passphrase]").fill(PASS);
  await device.getByRole("button", { name: "Continue" }).click();
  await expect(device.locator(".summary-meta")).toContainText("next key #2", CONFIRM);
  await expect(device.locator(".summary-meta")).toContainText("0 open");
});
