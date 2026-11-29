import { chromium } from "playwright-core";

const browser = await chromium.launch({ executablePath: process.env.AETHER_BROWSER_PATH || "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", headless: true });
const context = await browser.newContext({ serviceWorkers: "allow" });
const page = await context.newPage();
try {
  await page.goto(process.env.AETHER_PREVIEW_URL || "http://127.0.0.1:4173/");
  await page.getByPlaceholder("你的昵称").fill("OfflineUser");
  await page.getByRole("button", { name: "进入 Aether" }).click();
  await page.getByRole("button", { name: /消息$/ }).waitFor();
  await context.waitForEvent("serviceworker", { timeout: 10_000 }).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 1000));
  await context.setOffline(true);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: /消息$/ }).waitFor({ timeout: 10_000 });
  console.log("PASS: production PWA shell starts offline and reopens persisted local identity");
} finally { await browser.close(); }
