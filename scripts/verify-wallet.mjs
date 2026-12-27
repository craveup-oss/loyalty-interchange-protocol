// Checks the reward rows of the demo wallet in a real browser.
// Run `npm run build:ts` first. Set LIP_WALLET_SCREENSHOTS to keep screenshots.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { startWalletServer } from "../apps/wallet/dist/server.js";

const shots = process.env.LIP_WALLET_SCREENSHOTS ? resolve(process.env.LIP_WALLET_SCREENSHOTS) : undefined;
if (shots) mkdirSync(shots, { recursive: true });

const wallet = await startWalletServer({
  publicBaseUrl: "http://127.0.0.1:3230",
  cloudBaseUrl: "http://127.0.0.1:3220",
  tenantId: "demo-foodservice",
  providerId: "primary",
  demo: true
});
let browser;
try {
  browser = await chromium.launch(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: "chrome" });
  for (const width of [1280, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    await page.goto(wallet.url);
    await page.locator(".reward").first().waitFor();
    if (shots) await page.screenshot({ path: join(shots, `wallet-${width}.png`), fullPage: true });

    const rows = await page.locator(".reward").evaluateAll((rewards) => rewards.map((reward) => {
      const center = (box) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
      const icon = reward.querySelector(".reward-icon");
      const text = document.createRange();
      text.selectNodeContents(icon);
      const [row, square, star, pill] = [
        reward, icon, text, reward.querySelector(".pill")
      ].map((item) => center(item.getBoundingClientRect()));
      return {
        starOffset: Math.max(Math.abs(star.x - square.x), Math.abs(star.y - square.y)),
        iconOffset: Math.abs(square.y - row.y),
        pillOffset: Math.abs(pill.y - row.y),
        starSize: getComputedStyle(icon).fontSize
      };
    }));
    assert.ok(rows.length > 0, "The demo wallet has no rewards");
    for (const row of rows) {
      const detail = `${width}px wide: ${JSON.stringify(row)}`;
      assert.ok(row.starOffset <= 1, `Reward star is not centered in its square at ${detail}`);
      assert.ok(row.iconOffset <= 1, `Reward icon is not centered in its row at ${detail}`);
      assert.ok(row.pillOffset <= 1, `Ready badge is not centered in its row at ${detail}`);
      assert.equal(row.starSize, "20px", `Reward star has the wrong size at ${detail}`);
    }
    await page.close();
  }
  console.log("Wallet: reward icons and badges are centered on desktop and mobile.");
} finally {
  await browser?.close();
  await wallet.close();
}
