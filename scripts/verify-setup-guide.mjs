// Walks the first-run guide in a real browser against a throwaway database.
// Run `npm run build` first. Set LIP_SETUP_SCREENSHOTS to keep screenshots.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";

const port = Number(process.env.LIP_SETUP_PORT ?? 43_211);
const base = `http://127.0.0.1:${port}`;
const shots = process.env.LIP_SETUP_SCREENSHOTS ? resolve(process.env.LIP_SETUP_SCREENSHOTS) : undefined;
if (shots) mkdirSync(shots, { recursive: true });
const directory = mkdtempSync(join(tmpdir(), "lip-setup-guide-"));
const executablePath = [process.env.CHROME_BIN].find((path) => path && existsSync(path));

const server = spawn(process.execPath, [
  "packages/cli/dist/cli.js", "serve", "--port", String(port), "--database", join(directory, "lip.db")
], { stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, CI: "true" } });

async function ready() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (server.exitCode !== null) throw new Error(`OpenRegulars exited with code ${server.exitCode}`);
    const response = await fetch(`${base}/admin/`).catch(() => undefined);
    if (response?.ok) return;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error("OpenRegulars did not start");
}

let browser;
try {
  await ready();
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: "chrome" });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const problems = [];
  page.on("pageerror", (error) => problems.push(error.message));
  const shot = async (name) => {
    if (!shots) return;
    await page.screenshot({ path: join(shots, `${name}.png`), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: join(shots, `${name}-mobile.png`), fullPage: true });
    await page.setViewportSize({ width: 1280, height: 860 });
  };
  const heading = (name) => page.getByRole("heading", { name }).waitFor();
  const press = (name) => page.getByRole("button", { name }).click();

  await page.goto(`${base}/admin/`);
  await heading("Set up your loyalty program");
  assert.equal(await page.title(), "OpenRegulars");
  await page.locator(".setup-card").getByText("OpenRegulars", { exact: true }).waitFor();
  await shot("1-welcome");
  await press(/Set up my restaurant/);
  await page.getByLabel("Restaurant name").fill("Corner Coffee");
  await shot("2-restaurant");
  await press("Continue");
  await heading("How should guests earn?");
  await shot("3-model");
  await press("Continue");
  await heading("What is the first reward?");
  await shot("4-rules");
  await press("Run a test order");
  await heading("Guests get a reward after 10 orders");
  await shot("5-test");
  const assistantDraft = await fetch(`${base}/admin/api/v1/program/draft`, {
    method: "PUT",
    headers: { authorization: "Bearer lip-dev-key", "content-type": "application/json" },
    body: JSON.stringify({ program: {} })
  });
  assert.equal(assistantDraft.status, 200);
  await press("Go live");
  await page.getByText(/Program draft changed/).waitFor();
  await page.getByText(/Going live replaces the unpublished draft/).waitFor();
  await press("Go live");
  await heading("Bring your existing guests");
  await shot("6-guests");
  await page.getByLabel("Guest list (CSV)").setInputFiles({
    name: "guests.csv", mimeType: "text/csv",
    buffer: Buffer.from("member_id,display_name\nguest-1,Mina Park\nguest-2,Sam Lee\n")
  });
  await press("Add guests");
  await heading("Corner Coffee Rewards is ready");
  await page.getByText("2 guests added.").waitFor();
  await shot("7-done");
  await press("Open dashboard");
  await heading(/^Good (morning|afternoon|evening)/);
  await page.locator(".sidebar").getByText("OpenRegulars", { exact: true }).waitFor();
  await shot("8-dashboard");

  await page.reload();
  await heading(/^Good (morning|afternoon|evening)/);
  assert.equal(await page.getByRole("button", { name: "Set up my restaurant" }).count(), 0);

  await page.getByRole("navigation").getByRole("button", { name: "Configure" }).click();
  await page.getByLabel("Stamps to fill the card").fill("8");
  await shot("9-program");
  await press("Save draft");
  const review = page.getByRole("region", { name: /Draft waiting for your review/ });
  await review.getByText("8 stamps earns: Free coffee (free item worth up to $6).").waitFor();
  await shot("10-draft");
  await review.getByRole("button", { name: "Publish" }).click();
  await review.waitFor({ state: "detached" });
  await page.locator(".reward-grid").getByRole("button", { name: "Edit" }).first().click();
  await page.getByRole("dialog").waitFor();
  await shot("11-reward");
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await heading("Get started with OpenRegulars");

  // A server with its own key shows the loading and sign-in screens.
  const signIn = await (await browser.newContext()).newPage();
  signIn.setDefaultTimeout(10_000);
  let answer;
  const loadingSeen = new Promise((done) => { answer = done; });
  await signIn.route("**/admin/api/v1/bootstrap", async (route) => {
    await loadingSeen;
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, auth: { ...body.auth, default_local_key: false } } });
  });
  await signIn.goto(`${base}/admin/`);
  await signIn.getByText("Loading OpenRegulars", { exact: true }).waitFor();
  answer();
  await signIn.getByRole("heading", { name: "Sign in to OpenRegulars" }).waitFor();
  assert.deepEqual(problems, []);
  console.log("Setup guide: finished, survived reload, and published a changed stamp card.");
} finally {
  await browser?.close();
  if (server.exitCode === null) {
    const exited = new Promise((done) => server.once("exit", done));
    server.kill("SIGTERM");
    await exited;
  }
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
