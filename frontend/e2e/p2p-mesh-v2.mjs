import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const browser = await chromium.launch({ executablePath: process.env.AETHER_BROWSER_PATH || "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", headless: true });
const pages = [];
for (const name of ["Alice", "Bob", "Carol", "Dave"]) {
  const page = await (await browser.newContext()).newPage(); await page.goto("http://127.0.0.1:5173/");
  await page.evaluate(async (deviceName) => {
    const [{ createVault }, { P2PEngine }] = await Promise.all([import("/src/p2p/crypto.ts"), import("/src/p2p/engine.ts")]);
    const result = await createVault(deviceName, "mesh-test-local-passphrase");
    window.__mesh = new P2PEngine(result.session, []); window.__meshErrors = []; window.__mesh.onError = (message) => window.__meshErrors.push(message);
  }, name); pages.push(page);
}
const [a, b, c, d] = pages;
const id = (page) => page.evaluate(() => window.__mesh.session.publicIdentity.deviceId);
async function connect(left, right) {
  const offer = await left.evaluate(() => window.__mesh.offer()); const answer = await right.evaluate((code) => window.__mesh.answer(code), offer);
  await left.evaluate((code) => window.__mesh.finish(code), answer);
  const [leftId, rightId] = await Promise.all([id(left), id(right)]);
  await Promise.all([left.waitForFunction((peer) => window.__mesh.authFor(peer)?.proofVerified, rightId), right.waitForFunction((peer) => window.__mesh.authFor(peer)?.proofVerified, leftId)]);
  await Promise.all([left.evaluate((peer) => window.__mesh.trustPeer(peer), rightId), right.evaluate((peer) => window.__mesh.trustPeer(peer), leftId)]);
}

try {
  await connect(a, b); await connect(a, c); await connect(a, d);
  const roomId = await a.evaluate(async () => (await window.__mesh.createRoom("四人群聊")).roomId);
  for (const peer of [b, c, d]) await a.evaluate(([room, device]) => window.__mesh.invite(room, device), [roomId, await id(peer)]);
  for (const peer of [b, c, d]) await peer.waitForFunction((room) => window.__mesh.rooms().then((rooms) => rooms.some((item) => item.roomId === room)), roomId);
  await b.evaluate((room) => window.__mesh.sendText(room, "B 经 A 发给 C 和 D"), roomId);
  await Promise.all([c, d].map((peer) => peer.waitForFunction((room) => window.__mesh.messages(room).then((items) => items.some((item) => item.body === "B 经 A 发给 C 和 D")), roomId)));
  await a.evaluate((room) => window.__mesh.sendAttachment(room, new File([new TextEncoder().encode("encrypted attachment body")], "proof.txt", { type: "text/plain" })), roomId);
  await c.waitForFunction((room) => window.__mesh.messages(room).then((items) => items.some((item) => item.attachmentName === "proof.txt" && item.attachmentReady)), roomId, { timeout: 15000 });
  const carolId = await id(c); await a.evaluate(([room, peer]) => window.__mesh.removeMember(room, peer), [roomId, carolId]);
  await a.evaluate((room) => window.__mesh.sendText(room, "轮换后的群消息"), roomId);
  await d.waitForFunction((room) => window.__mesh.messages(room).then((items) => items.some((item) => item.body === "轮换后的群消息")), roomId);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(await c.evaluate((room) => window.__mesh.messages(room).then((items) => items.some((item) => item.body === "轮换后的群消息")), roomId), false);
  assert.deepEqual((await Promise.all(pages.map((page) => page.evaluate(() => window.__meshErrors)))).flat(), []);
  console.log("PASS: four isolated browsers form a partial mesh; group ciphertext relays, attachment syncs, and removed member cannot read the rotated epoch");
} finally { for (const page of pages) await page.evaluate(() => window.__mesh?.close()).catch(() => {}); await browser.close(); }
