import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const browser = await chromium.launch({ executablePath: process.env.AETHER_BROWSER_PATH || "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", headless: true });
const pages = [];
for (const name of ["Alice", "Bob", "Carol"]) {
  const page = await (await browser.newContext()).newPage();
  await page.goto("http://127.0.0.1:5173/");
  await page.evaluate(async (deviceName) => {
    const [{ createVault }, { P2PEngine }, { saveVault }] = await Promise.all([
      import("/src/p2p/crypto.ts"), import("/src/p2p/engine.ts"), import("/src/p2p/storage.ts"),
    ]);
    const result = await createVault(deviceName, "relay-test-local-passphrase");
    await saveVault(result.record);
    window.__relayEngine = new P2PEngine(result.session, []);
    window.__relayErrors = [];
    window.__relayEngine.onError = (message) => window.__relayErrors.push(message);
  }, name);
  pages.push(page);
}
const [a, b, c] = pages;
const id = (page) => page.evaluate(() => window.__relayEngine.session.publicIdentity.deviceId);

async function connect(left, right) {
  const offer = await left.evaluate(() => window.__relayEngine.offer());
  const answer = await right.evaluate((code) => window.__relayEngine.answer(code), offer);
  await left.evaluate((code) => window.__relayEngine.finish(code), answer);
  await Promise.all([left.waitForFunction(() => [...window.__relayEngine.links.keys()].some((peer) => window.__relayEngine.authFor(peer)?.proofVerified)), right.waitForFunction(() => [...window.__relayEngine.links.keys()].some((peer) => window.__relayEngine.authFor(peer)?.proofVerified))]);
  const [leftId, rightId] = await Promise.all([id(left), id(right)]);
  await Promise.all([left.evaluate((peer) => window.__relayEngine.trustPeer(peer), rightId), right.evaluate((peer) => window.__relayEngine.trustPeer(peer), leftId)]);
}

try {
  await connect(a, b);
  const bobId = await id(b);
  const aliceId = await id(a);
  const roomId = await a.evaluate(async (peer) => (await window.__relayEngine.createDirect(peer)).roomId, bobId);
  await b.waitForFunction((room) => window.__relayEngine.rooms().then((items) => items.some((item) => item.roomId === room)), roomId);
  await connect(a, c);
  await connect(c, b);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await Promise.all([
    a.evaluate((peer) => window.__relayEngine.links.get(peer)?.channel?.close(), bobId),
    b.evaluate((peer) => window.__relayEngine.links.get(peer)?.channel?.close(), aliceId),
  ]);
  await a.evaluate((room) => window.__relayEngine.sendText(room, "只经 Carol 转发的私聊密文"), roomId);
  await b.waitForFunction((room) => window.__relayEngine.messages(room).then((items) => items.some((item) => item.body === "只经 Carol 转发的私聊密文")), roomId, { timeout: 15000 });
  const carolRooms = await c.evaluate(() => window.__relayEngine.rooms());
  assert.equal(carolRooms.some((room) => room.roomId === roomId), false, "relay must not receive the private room or its key");
  await a.waitForFunction((room) => window.__relayEngine.messages(room).then((items) => items.some((item) => item.body === "只经 Carol 转发的私聊密文" && item.deliveryState === "已送达")), roomId, { timeout: 15000 });
  await Promise.all([
    a.waitForFunction((peer) => window.__relayEngine.links.get(peer)?.ready, bobId, { timeout: 15000 }),
    b.waitForFunction((peer) => window.__relayEngine.links.get(peer)?.ready, aliceId, { timeout: 15000 }),
  ]).catch(async (error) => {
    console.error("A", await a.evaluate((peer) => ({ status: window.__relayEngine.links.get(peer)?.status, connection: window.__relayEngine.links.get(peer)?.connection.connectionState, ice: window.__relayEngine.links.get(peer)?.connection.iceConnectionState, errors: window.__relayErrors }), bobId));
    console.error("B", await b.evaluate((peer) => ({ status: window.__relayEngine.links.get(peer)?.status, connection: window.__relayEngine.links.get(peer)?.connection.connectionState, ice: window.__relayEngine.links.get(peer)?.connection.iceConnectionState, errors: window.__relayErrors }), aliceId));
    throw error;
  });
  console.log("PASS: friend relays signed private ciphertext and receipt, then carries automatic ICE-restart signaling without receiving the private room key");
} finally {
  for (const page of pages) await page.evaluate(() => window.__relayEngine?.close()).catch(() => {});
  await browser.close();
}
