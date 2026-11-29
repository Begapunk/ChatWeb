import "fake-indexeddb/auto";
import { expect, it } from "vitest";
import { createVault, encryptMessage, newHeader } from "./crypto";
import { ackReplica, beginAttachmentTransfer, createRoom, database, deleteLocalMessage, exportPortableData, getAttachment, getEnvelope, getPeer, getRoom, getSetting, importPortableData, listOutbox, listRoomEnvelopes, loadVault, saveAttachment, saveAttachmentTransferPart, savePeer, saveRoomDraft, saveSetting, saveVault, setRoomPinned, storeIncoming, storeOutgoing, verifyPeer } from "./storage";

async function seedVersionOneDatabase(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open("aether-p2p-v1", 1);
    request.onupgradeneeded = () => {
      const db = request.result; db.createObjectStore("vault"); db.createObjectStore("rooms", { keyPath: "roomId" }).createIndex("by-updated", "updatedAt");
      db.createObjectStore("peers", { keyPath: "deviceId" }); const envelopes = db.createObjectStore("envelopes", { keyPath: "messageId" });
      envelopes.createIndex("by-room-lamport", ["roomId", "lamportTimestamp"]); envelopes.createIndex("by-sender-sequence", ["senderDeviceId", "senderSequence"], { unique: true });
      db.createObjectStore("outbox", { keyPath: "messageId" }).createIndex("by-next-attempt", "nextAttemptAt"); db.createObjectStore("attachments", { keyPath: "attachmentId" }); db.createObjectStore("settings", { keyPath: "key" });
    };
    request.onsuccess = () => { const tx = request.result.transaction("settings", "readwrite"); tx.objectStore("settings").put({ key: "legacy-marker", value: "preserved" }); tx.oncomplete = () => { request.result.close(); resolve(); }; tx.onerror = () => reject(tx.error); }; request.onerror = () => reject(request.error);
  });
}

it("stores signed ciphertext, prevents duplicate sequences, and tracks replica acknowledgements", async () => {
  await seedVersionOneDatabase();
  const alice = await createVault("Alice", "correct horse battery staple");
  const bob = await createVault("Bob", "another long safe passphrase");
  await saveVault(alice.record);
  expect(await getSetting("legacy-marker")).toBe("preserved");
  expect((await loadVault())?.publicIdentity.deviceId).toBe(alice.record.publicIdentity.deviceId);

  const peer = await savePeer(bob.record.publicIdentity);
  expect(peer.verifiedAt).toBeNull();
  await verifyPeer(peer.deviceId);
  expect((await getPeer(peer.deviceId))?.verifiedAt).toBeTypeOf("number");

  const roomId = crypto.randomUUID();
  alice.session.createRoom(roomId);
  await createRoom({
    roomId, name: "Private room", ownerDeviceId: alice.record.publicIdentity.deviceId,
    members: [alice.record.publicIdentity, bob.record.publicIdentity], currentEpoch: 1,
    createdAt: Date.now(), updatedAt: Date.now(), lastReadLamport: 0,
  }, alice.record.publicIdentity.deviceId);
  await saveRoomDraft(roomId, "离线草稿");
  await setRoomPinned(roomId, true);
  expect((await getRoom(roomId))?.draft).toBe("离线草稿");
  expect((await getRoom(roomId))?.pinnedAt).toBeTypeOf("number");
  const transfer = await beginAttachmentTransfer({ attachmentId: crypto.randomUUID(), messageId: "attachment-message", roomId,
    sha256: "a".repeat(64), total: 3, chunks: 2 });
  const resumed = await saveAttachmentTransferPart(transfer.attachmentId, 0, new Uint8Array([1, 2]));
  expect(new Uint8Array(resumed.parts[0]!)).toEqual(new Uint8Array([1, 2]));

  const header = newHeader({ roomId, senderDeviceId: alice.record.publicIdentity.deviceId, senderSequence: 1, lamportTimestamp: 1, epoch: 1 });
  const envelope = encryptMessage(alice.session, header, { kind: "text", body: "not in database plaintext" });
  await storeOutgoing(envelope, [bob.record.publicIdentity.deviceId]);
  expect((await getEnvelope(header.messageId))?.envelope.ciphertext).toBe(envelope.ciphertext);
  expect((await listRoomEnvelopes(roomId))[0]?.envelope.ciphertext).not.toContain("not in database plaintext");
  expect((await listOutbox()).find((item) => item.messageId === header.messageId)?.pendingDeviceIds).toEqual([bob.record.publicIdentity.deviceId]);
  expect(await storeIncoming(envelope)).toBe(false);

  const fork = encryptMessage(alice.session, { ...header, messageId: crypto.randomUUID() }, { kind: "text", body: "fork" });
  await expect(storeIncoming(fork)).rejects.toThrow("同一设备序号");

  const attachmentId = crypto.randomUUID();
  const attachmentBytes = new Uint8Array([9, 8, 7, 6]);
  await saveAttachment({ attachmentId, roomId, messageId: header.messageId, encryptedBytes: attachmentBytes.buffer,
    sha256: "b".repeat(64), totalBytes: attachmentBytes.byteLength, storedAt: Date.now() });
  await saveSetting("profile-avatar", "🌿");
  await saveSetting("local-device-secret", "must-not-enter-portable-data");
  const snapshot = await exportPortableData();
  expect(JSON.stringify(snapshot)).not.toContain("must-not-enter-portable-data");
  expect(snapshot.attachments).toHaveLength(1);

  const tampered = structuredClone(snapshot);
  const originalSignature = tampered.envelopes[0]!.envelope.signature;
  tampered.envelopes[0]!.envelope.signature = `${originalSignature.startsWith("A") ? "B" : "A"}${originalSignature.slice(1)}`;
  await expect(importPortableData(tampered, alice.record.publicIdentity.deviceId)).rejects.toThrow("签名无效");

  const db = await database();
  const clear = db.transaction(["rooms", "peers", "envelopes", "outbox", "attachments", "settings"], "readwrite");
  for (const store of ["rooms", "peers", "envelopes", "outbox", "attachments", "settings"] as const) await clear.objectStore(store).clear();
  await clear.done;
  await importPortableData(snapshot, alice.record.publicIdentity.deviceId);
  expect((await getRoom(roomId))?.draft).toBe("离线草稿");
  expect((await getPeer(bob.record.publicIdentity.deviceId))?.verifiedAt).toBeTypeOf("number");
  expect((await getEnvelope(header.messageId))?.envelope.ciphertext).toBe(envelope.ciphertext);
  expect((await listOutbox()).find((item) => item.messageId === header.messageId)?.pendingDeviceIds).toEqual([bob.record.publicIdentity.deviceId]);
  expect(new Uint8Array((await getAttachment(attachmentId))!.encryptedBytes)).toEqual(attachmentBytes);
  expect(await getSetting("profile-avatar")).toBe("🌿");
  expect(await getSetting("local-device-secret")).toBeUndefined();

  expect(await ackReplica(header.messageId, bob.record.publicIdentity.deviceId)).toBe(2);
  expect((await listOutbox()).find((item) => item.messageId === header.messageId)).toBeUndefined();
  await deleteLocalMessage(header.messageId);
  expect(await getEnvelope(header.messageId)).toBeUndefined();
  expect(await storeIncoming(envelope)).toBe(false);
  alice.session.lock();
  bob.session.lock();
});
