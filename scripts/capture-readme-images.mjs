// Retakes the README images from the real product with synthetic data.
// Run `npm run build` first. Needs Chrome, plus img2webp (libwebp) for the animation.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { writeSampleHistory } from "./readme-history.mjs";

const output = resolve("docs/images/readme");
const directory = mkdtempSync(join(tmpdir(), "lip-readme-"));
const adminUrl = "http://127.0.0.1:43212";
const walletUrl = "http://127.0.0.1:43213";
const cafeUrl = "http://127.0.0.1:43214";
const landingUrl = `file://${resolve("landing/index.html")}`;
mkdirSync(output, { recursive: true });

const run = (args, env = {}) => spawn(process.execPath, args, {
  stdio: "ignore", env: { ...process.env, CI: "true", ...env }
});
const servers = [
  run(["packages/cli/dist/cli.js", "serve", "--port", "43212", "--database", join(directory, "lip.db")]),
  run(["apps/wallet/dist/cli.js"], { WALLET_DEMO: "true", WALLET_PORT: "43213" })
];

async function ready(url) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if ((await fetch(url).catch(() => undefined))?.ok) return;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`${url} did not start`);
}

async function admin(path, method, body) {
  const response = await fetch(`${adminUrl}/admin/api/v1/${path}`, {
    method,
    headers: { authorization: "Bearer lip-dev-key", "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!response.ok) throw new Error(`${path} returned ${response.status}: ${await response.text()}`);
  return response.json();
}

let browser;
try {
  await Promise.all([ready(`${adminUrl}/admin/`), ready(walletUrl)]);
  browser = await chromium.launch(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: "chrome" });
  const open = async (url, width, height) => {
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2 });
    const page = await context.newPage();
    await page.goto(url);
    return page;
  };
  const shot = (page, name) => page.screenshot({ path: join(output, `${name}.png`) });

  // The setup guide, one frame per step.
  const guide = await open(`${adminUrl}/admin/`, 760, 560);
  const frames = [];
  const frame = async (heading) => {
    await guide.getByRole("heading", { name: heading }).waitFor();
    const path = join(directory, `frame-${frames.length}.png`);
    await guide.evaluate(() => document.activeElement?.blur());
    await guide.screenshot({ path, scale: "css" });
    frames.push(path);
  };
  const press = (name) => guide.getByRole("button", { name }).click();
  await frame("Set up your loyalty program");
  await press(/Set up my restaurant/);
  await guide.getByLabel("Restaurant name").fill("Corner Coffee");
  await frame("What is your restaurant called?");
  await press("Continue");
  await frame("How should guests earn?");
  await press("Continue");
  await frame("What is the first reward?");
  await press("Run a test order");
  await frame("Guests get a reward after 10 orders");
  execFileSync("img2webp", [
    "-loop", "0", "-lossy", "-q", "85",
    ...frames.flatMap((path, index) => ["-d", index === frames.length - 1 ? "4000" : "1800", path]),
    "-o", join(output, "setup-guide.webp")
  ], { stdio: "ignore" });

  // The seeded workspace.
  const page = await open(`${adminUrl}/admin/`, 1140, 760);
  await page.getByRole("button", { name: /Look around first/ }).click();
  await page.getByRole("heading", { name: /^Good (morning|afternoon|evening)/ }).waitFor();
  const visitIn = (target) => (name) => target.getByRole("navigation").getByRole("button", { name }).click();
  const visit = visitIn(page);
  await visit("Ledger");
  await shot(page, "ledger");
  await page.setViewportSize({ width: 960, height: 640 });
  await visit("Configure");
  await shot(page, "program");

  // A draft as an assistant would leave it.
  const { program } = await admin("setup/preview", "POST", { answers: {
    restaurant_name: "Corner Coffee", currency: "USD", model: "stamps", reward_threshold: 10,
    reward: { name: "Free coffee", type: "free_item", value_minor_units: 600 },
    typical_order_minor_units: 550
  } });
  await admin("program/draft", "PUT", { program });

  // The same café after eight weeks of visits.
  const cafeDatabase = join(directory, "cafe.db");
  await writeSampleHistory(cafeDatabase, program);
  servers.push(run(["packages/cli/dist/cli.js", "serve", "--no-seed", "--port", "43214", "--database", cafeDatabase]));
  await ready(`${cafeUrl}/admin/`);
  const cafe = await open(`${cafeUrl}/admin/`, 1280, 800);
  await cafe.getByRole("heading", { name: /^Good (morning|afternoon|evening)/ }).waitFor();
  await cafe.evaluate(() => document.fonts.ready);
  const dashboard = await cafe.screenshot();
  await cafe.setViewportSize({ width: 1140, height: 760 });
  await visitIn(cafe)("Members");
  await cafe.getByRole("button", { name: "Maya Chen", exact: true }).click();
  await shot(cafe, "members");
  await visitIn(cafe)("Marketing");
  await cafe.getByRole("button", { name: /^Gone quiet/ }).click();
  await shot(cafe, "marketing");
  await page.reload();
  await page.getByRole("region", { name: /Draft waiting/ }).waitFor();
  await shot(page, "draft-review");

  const wallet = await open(walletUrl, 960, 640);
  await shot(wallet, "wallet");

  const phone = await open(walletUrl, 375, 760);
  const hero = await open("about:blank", 1280, 800);
  const image = (bytes) => `data:image/png;base64,${bytes.toString("base64")}`;
  await hero.setContent(`<style>
    body { background: linear-gradient(135deg, #eef0e8, #dcebe1 60%, #b9d4c3); height: 800px; margin: 0; overflow: hidden; position: relative; }
    img { display: block; position: absolute; }
    .desktop { border-radius: 14px; box-shadow: 0 24px 60px rgba(5, 46, 22, .28); left: 56px; top: 64px; width: 1072px; }
    .phone { border: 9px solid #111; border-radius: 40px; bottom: 36px; box-shadow: 0 24px 50px rgba(5, 46, 22, .4); right: 48px; width: 266px; }
  </style><img class="desktop" src="${image(dashboard)}"><img class="phone" src="${image(await phone.screenshot())}">`);
  await hero.waitForFunction(() => [...document.images].every((item) => item.complete));
  await shot(hero, "hero");

  const landing = await open(landingUrl, 1280, 800);
  await landing.locator("#walkthrough").scrollIntoViewIfNeeded();
  await landing.evaluate(() => {
    document.documentElement.style.scrollBehavior = "auto";
    const next = document.querySelector("#next");
    for (let index = 0; index < 13; index += 1) next.click();
    window.scrollTo(0, document.querySelector("#walkthrough").offsetTop);
  });
  await landing.waitForTimeout(300);
  await shot(landing, "checkout");
} finally {
  await browser?.close();
  for (const server of servers) server.kill("SIGTERM");
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
