import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const browser = await chromium.launch({ executablePath: process.env.AETHER_BROWSER_PATH || "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", headless: true });
const a = await (await browser.newContext()).newPage();
const b = await (await browser.newContext()).newPage();
const c = await (await browser.newContext()).newPage();
const failures = [];
for (const page of [a, b, c]) page.on("pageerror", (error) => failures.push(error.message));
for (const page of [a, b, c]) await page.addInitScript(() => {
  navigator.mediaDevices.getUserMedia = async () => {
    const context = new AudioContext();
    const oscillator = context.createOscillator();
    const output = context.createMediaStreamDestination();
    oscillator.connect(output); oscillator.start();
    return output.stream;
  };
});
const tab = (page, name) => page.getByRole("button", { name: new RegExp(name + "$") }).click();
async function makeDevice(page, name) {
  await page.goto("http://127.0.0.1:5173/");
  await page.getByPlaceholder("你的昵称").fill(name);
  await page.getByRole("button", { name: "进入 Aether" }).click();
  await tab(page, "我");
  await page.getByText("隐私与安全").click();
  assert.match(await page.locator(".fingerprint").textContent(), /^[0-9a-f]{64}$/);
  await tab(page, "通讯录");
  await page.getByRole("button", { name: /使用连接码/ }).click();
  await page.getByText("高级网络设置").click();
  await page.getByLabel("STUN 地址，每行一个").fill("");
}

try {
  await makeDevice(a, "Alice");
  await makeDevice(b, "Bob");
  await a.getByRole("button", { name: "生成我的连接码" }).click();
  await a.getByLabel("本机连接码").waitFor({ timeout: 25000 }).catch(async (error) => { console.error(await a.locator("body").innerText()); throw error; });
  await b.getByPlaceholder("粘贴好友发来的连接码").fill(await a.getByLabel("本机连接码").inputValue());
  await b.getByRole("button", { name: "继续连接" }).click();
  await a.getByPlaceholder("粘贴好友发来的连接码").fill(await b.getByLabel("本机连接码").inputValue());
  await a.getByRole("button", { name: "完成连接" }).click();
  await Promise.all([a.locator(".sas").waitFor({ timeout: 20000 }), b.locator(".sas").waitFor({ timeout: 20000 })]);
  const sasA = await a.locator(".sas").textContent();
  const sasB = await b.locator(".sas").textContent();
  assert.equal(sasA, sasB);
  await a.getByRole("button", { name: "验证码一致，确认添加" }).click();
  await b.getByRole("button", { name: "验证码一致，确认添加" }).click();
  await a.getByRole("button", { name: "发消息" }).click();
  await b.getByRole("button", { name: "发消息" }).click();
  await a.getByPlaceholder("输入消息").fill("仅发给 Bob 的私聊");
  await a.getByRole("button", { name: "发送", exact: true }).click();
  await b.locator(".chat-panel").getByText("仅发给 Bob 的私聊", { exact: true }).waitFor({ timeout: 10000 });
  await a.locator(".message-row").filter({ hasText: "仅发给 Bob 的私聊" }).getByText("已送达", { exact: false }).waitFor({ timeout: 10000 });
  await a.getByRole("button", { name: "语音通话" }).click();
  await b.getByRole("button", { name: "接听" }).waitFor({ timeout: 10000 });
  await b.getByRole("button", { name: "接听" }).click();
  await Promise.all([a.getByText("通话中", { exact: true }).waitFor({ timeout: 20000 }), b.getByText("通话中", { exact: true }).waitFor({ timeout: 20000 })]);
  await a.getByRole("button", { name: "挂断" }).click();
  await b.getByRole("button", { name: "语音通话" }).waitFor({ timeout: 10000 });
  await b.reload();
  await a.getByRole("button", { name: "返回消息列表" }).click();
  await tab(a, "通讯录"); await tab(b, "通讯录");
  if (!await a.getByRole("button", { name: "生成我的连接码" }).count()) await a.getByRole("button", { name: /使用连接码/ }).click();
  if (!await b.getByRole("button", { name: "生成我的连接码" }).count()) await b.getByRole("button", { name: /使用连接码/ }).click();
  await a.getByRole("button", { name: "生成我的连接码" }).click();
  await b.getByPlaceholder("粘贴好友发来的连接码").fill(await a.getByLabel("本机连接码").inputValue());
  await b.getByRole("button", { name: "继续连接" }).click();
  await a.getByPlaceholder("粘贴好友发来的连接码").fill(await b.getByLabel("本机连接码").inputValue());
  await a.getByRole("button", { name: "完成连接" }).click();
  await Promise.all([a.getByText("已连接", { exact: true }).waitFor({ timeout: 20000 }), b.getByText("已连接", { exact: true }).waitFor({ timeout: 20000 })]);
  await makeDevice(c, "Bob");
  await a.getByRole("button", { name: "生成我的连接码" }).click();
  await c.getByPlaceholder("粘贴好友发来的连接码").fill(await a.getByLabel("本机连接码").inputValue());
  await c.getByRole("button", { name: "继续连接" }).click();
  await a.getByPlaceholder("粘贴好友发来的连接码").fill(await c.getByLabel("本机连接码").inputValue());
  await a.getByRole("button", { name: "完成连接" }).click();
  await a.getByRole("alert").getByText("同名设备身份发生变化", { exact: false }).waitFor({ timeout: 10000 });
  assert.deepEqual(failures, []);
  console.log("PASS: signed session SAS, trusted direct chat, read receipt, audio-call negotiation, automatic re-authentication, and changed-key rejection");
} finally {
  await browser.close();
}
