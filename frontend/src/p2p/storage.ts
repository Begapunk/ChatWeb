import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import { verifyEnvelope, verifyPublicIdentity, type PublicIdentity, type SignedEnvelope, type VaultRecord } from "./crypto";

const DATABASE_NAME = "aether-p2p-v1";
const DATABASE_VERSION = 2;

export interface RoomRecord {
  roomId: string;
  name: string;
  ownerDeviceId: string;
  members: PublicIdentity[];
  currentEpoch: number;
  createdAt: number;
  updatedAt: number;
  lastReadLamport: number;
  removedAt?: number;
  kind?: "group" | "direct";
  pinnedAt?: number | null;
  draft?: string;
}

export interface PeerRecord {
  deviceId: string;
  identity: PublicIdentity;
  verifiedAt: number | null;
  lastSeenAt: number | null;
  revokedAt?: number | null;
  alias?: string;
}

export interface StoredEnvelope {
  messageId: string;
  roomId: string;
  senderDeviceId: string;
  senderSequence: number;
  lamportTimestamp: number;
  envelope: SignedEnvelope;
  storedAt: number;
  ackedBy: string[];
  readBy?: string[];
  cancelledAt?: number;
}

export interface OutboxItem {
  messageId: string;
  roomId: string;
  pendingDeviceIds: string[];
  attempts: number;
  nextAttemptAt: number;
}

export interface AttachmentRecord {
  attachmentId: string;
  roomId: string;
  messageId: string;
  encryptedBytes: ArrayBuffer;
  sha256: string;
  totalBytes: number;
  storedAt: number;
}

export interface AttachmentTransferRecord {
  attachmentId: string;
  messageId: string;
  roomId: string;
  sha256: string;
  total: number;
  chunks: number;
  parts: Array<ArrayBuffer | null>;
  updatedAt: number;
}

export interface PortableDataSnapshot {
  format: 1;
  rooms: RoomRecord[];
  peers: PeerRecord[];
  envelopes: StoredEnvelope[];
  outbox: OutboxItem[];
  attachments: Array<Omit<AttachmentRecord, "encryptedBytes"> & { encryptedBase64: string }>;
  settings: Array<{ key: string; value: unknown }>;
}

interface AetherDatabase extends DBSchema {
  vault: { key: string; value: VaultRecord };
  rooms: { key: string; value: RoomRecord; indexes: { "by-updated": number } };
  peers: { key: string; value: PeerRecord };
  envelopes: {
    key: string;
    value: StoredEnvelope;
    indexes: {
      "by-room-lamport": [string, number];
      "by-sender-sequence": [string, number];
    };
  };
  outbox: { key: string; value: OutboxItem; indexes: { "by-next-attempt": number } };
  attachments: { key: string; value: AttachmentRecord };
  attachmentTransfers: { key: string; value: AttachmentTransferRecord };
  settings: { key: string; value: { key: string; value: unknown } };
}

let databasePromise: Promise<IDBPDatabase<AetherDatabase>> | null = null;

export function database(): Promise<IDBPDatabase<AetherDatabase>> {
  if (!databasePromise) {
    databasePromise = openDB<AetherDatabase>(DATABASE_NAME, DATABASE_VERSION, {
      upgrade(db, oldVersion) {
        if (oldVersion < 1) {
          db.createObjectStore("vault");
          db.createObjectStore("rooms", { keyPath: "roomId" }).createIndex("by-updated", "updatedAt");
          db.createObjectStore("peers", { keyPath: "deviceId" });
          const envelopes = db.createObjectStore("envelopes", { keyPath: "messageId" });
          envelopes.createIndex("by-room-lamport", ["roomId", "lamportTimestamp"]);
          envelopes.createIndex("by-sender-sequence", ["senderDeviceId", "senderSequence"], { unique: true });
          db.createObjectStore("outbox", { keyPath: "messageId" }).createIndex("by-next-attempt", "nextAttemptAt");
          db.createObjectStore("attachments", { keyPath: "attachmentId" });
          db.createObjectStore("settings", { keyPath: "key" });
        }
        if (oldVersion < 2) db.createObjectStore("attachmentTransfers", { keyPath: "attachmentId" });
      },
      blocked() {
        throw new Error("另一个 Aether 标签页仍在使用旧数据库，请关闭后重试");
      },
    }).catch((error: unknown) => {
      databasePromise = null;
      throw error;
    });
  }
  return databasePromise;
}

export async function loadVault(): Promise<VaultRecord | undefined> {
  return (await database()).get("vault", "primary");
}

export async function saveVault(record: VaultRecord): Promise<void> {
  if (record.format !== 1 || !verifyPublicIdentity(record.publicIdentity)) throw new Error("设备保险箱无效");
  await (await database()).put("vault", record, "primary");
}

export async function savePeer(identity: PublicIdentity): Promise<PeerRecord> {
  if (!verifyPublicIdentity(identity)) throw new Error("设备身份签名无效");
  const db = await database();
  const existing = await db.get("peers", identity.deviceId);
  if (existing && (existing.identity.signingPublicKey !== identity.signingPublicKey || existing.identity.exchangePublicKey !== identity.exchangePublicKey)) {
    throw new Error("设备身份密钥发生变化；请人工核对并重新配对");
  }
  const next = existing ? { ...existing, identity: { ...identity, name: identity.name } } : { deviceId: identity.deviceId, identity, verifiedAt: null, lastSeenAt: null };
  await db.put("peers", next);
  return next;
}

export async function verifyPeer(deviceId: string): Promise<void> {
  const db = await database();
  const peer = await db.get("peers", deviceId);
  if (!peer) throw new Error("未知设备");
  await db.put("peers", { ...peer, verifiedAt: Date.now(), revokedAt: null });
}

export async function revokePeerTrust(deviceId: string): Promise<void> {
  const db = await database();
  const peer = await db.get("peers", deviceId);
  if (!peer) throw new Error("未知设备");
  await db.put("peers", { ...peer, verifiedAt: null, revokedAt: Date.now() });
}

export async function setPeerAlias(deviceId: string, alias: string): Promise<void> {
  const db = await database();
  const peer = await db.get("peers", deviceId);
  if (!peer) throw new Error("未知设备");
  await db.put("peers", { ...peer, alias: alias.trim().slice(0, 64) });
}

export async function markPeerSeen(deviceId: string): Promise<void> {
  const db = await database();
  const peer = await db.get("peers", deviceId);
  if (peer) await db.put("peers", { ...peer, lastSeenAt: Date.now() });
}

export async function getPeer(deviceId: string): Promise<PeerRecord | undefined> {
  return (await database()).get("peers", deviceId);
}

export async function listPeers(): Promise<PeerRecord[]> {
  return (await database()).getAll("peers");
}

export async function createRoom(record: RoomRecord, myDeviceId: string): Promise<void> {
  if (!record.roomId || !record.name.trim() || record.members.length < 1 || record.members.length > 4) throw new Error("房间人数必须在 1 至 4 人之间");
  if (record.kind === "direct" && record.members.length !== 2) throw new Error("私聊必须且只能有两台设备");
  if (!record.members.some((member) => member.deviceId === myDeviceId) || !record.members.some((member) => member.deviceId === record.ownerDeviceId)) {
    throw new Error("房间成员信息不完整");
  }
  const memberIds = record.members.map((member) => member.deviceId);
  if (new Set(memberIds).size !== memberIds.length || !record.members.every(verifyPublicIdentity)) throw new Error("房间成员身份无效或重复");
  await (await database()).add("rooms", record);
}

export async function getRoom(roomId: string): Promise<RoomRecord | undefined> {
  return (await database()).get("rooms", roomId);
}

export async function saveRoom(record: RoomRecord, myDeviceId: string): Promise<void> {
  if (!record.roomId || !record.name.trim() || record.members.length < 1 || record.members.length > 4 ||
      !record.members.some((member) => member.deviceId === myDeviceId) ||
      new Set(record.members.map((member) => member.deviceId)).size !== record.members.length ||
      !record.members.every(verifyPublicIdentity)) throw new Error("房间成员信息无效");
  if (record.kind === "direct" && record.members.length !== 2) throw new Error("私聊必须且只能有两台设备");
  const db = await database();
  const previous = await db.get("rooms", record.roomId);
  if (previous && previous.ownerDeviceId !== record.ownerDeviceId) throw new Error("房间创建者发生变化");
  if (previous && (previous.kind ?? "group") !== (record.kind ?? "group")) throw new Error("房间类型不可更改");
  if (previous?.kind === "direct" && (record.members.length !== 2 ||
      previous.members.some((member) => !record.members.some((next) => next.deviceId === member.deviceId && next.signingPublicKey === member.signingPublicKey && next.exchangePublicKey === member.exchangePublicKey)))) {
    throw new Error("私聊成员身份不可更改");
  }
  await db.put("rooms", record);
}

export async function listRooms(): Promise<RoomRecord[]> {
  const rooms = await (await database()).getAllFromIndex("rooms", "by-updated");
  return rooms.sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0) || b.updatedAt - a.updatedAt);
}

export async function setRoomRead(roomId: string, lamport: number): Promise<void> {
  const db = await database();
  const room = await db.get("rooms", roomId);
  if (!room) throw new Error("未知房间");
  room.lastReadLamport = Math.max(room.lastReadLamport, lamport);
  await db.put("rooms", room);
}

export async function setRoomPinned(roomId: string, pinned: boolean): Promise<void> {
  const db = await database();
  const room = await db.get("rooms", roomId);
  if (!room) throw new Error("会话不存在");
  await db.put("rooms", { ...room, pinnedAt: pinned ? Date.now() : null });
}

export async function saveRoomDraft(roomId: string, draft: string): Promise<void> {
  const db = await database();
  const room = await db.get("rooms", roomId);
  if (!room) return;
  await db.put("rooms", { ...room, draft: draft.slice(0, 10_000) });
}

function validateEnvelopeForRoom(envelope: SignedEnvelope, room: RoomRecord): void {
  if (envelope.header.roomId !== room.roomId) throw new Error("消息房间不匹配");
  const sender = room.members.find((member) => member.deviceId === envelope.header.senderDeviceId);
  if (!sender || !verifyEnvelope(envelope, sender)) throw new Error("消息发送者或签名无效");
}

export async function storeIncoming(envelope: SignedEnvelope): Promise<boolean> {
  const db = await database();
  const room = await db.get("rooms", envelope.header.roomId);
  if (!room) throw new Error("未知房间");
  validateEnvelopeForRoom(envelope, room);
  const tx = db.transaction(["envelopes", "rooms", "settings"], "readwrite");
  const messages = tx.objectStore("envelopes");
  if (await tx.objectStore("settings").get(`deleted-message:${envelope.header.messageId}`)) { await tx.done; return false; }
  const existing = await messages.get(envelope.header.messageId);
  if (existing) {
    await tx.done;
    return false;
  }
  const sameSequence = await messages.index("by-sender-sequence").get([envelope.header.senderDeviceId, envelope.header.senderSequence]);
  if (sameSequence) {
    await tx.done;
    throw new Error("同一设备序号出现不同消息，已拒绝写入");
  }
  await messages.add({
    messageId: envelope.header.messageId,
    roomId: envelope.header.roomId,
    senderDeviceId: envelope.header.senderDeviceId,
    senderSequence: envelope.header.senderSequence,
    lamportTimestamp: envelope.header.lamportTimestamp,
    envelope,
    storedAt: Date.now(),
    ackedBy: [],
  });
  room.updatedAt = Date.now();
  await tx.objectStore("rooms").put(room);
  await tx.done;
  return true;
}

export async function storeOutgoing(envelope: SignedEnvelope, recipientDeviceIds: string[]): Promise<void> {
  const db = await database();
  const room = await db.get("rooms", envelope.header.roomId);
  if (!room) throw new Error("未知房间");
  validateEnvelopeForRoom(envelope, room);
  const allowed = new Set(room.members.map((member) => member.deviceId));
  if (recipientDeviceIds.some((id) => !allowed.has(id) || id === envelope.header.senderDeviceId)) throw new Error("收件设备不在房间中");
  const tx = db.transaction(["envelopes", "outbox", "rooms"], "readwrite");
  await tx.objectStore("envelopes").add({
    messageId: envelope.header.messageId,
    roomId: envelope.header.roomId,
    senderDeviceId: envelope.header.senderDeviceId,
    senderSequence: envelope.header.senderSequence,
    lamportTimestamp: envelope.header.lamportTimestamp,
    envelope,
    storedAt: Date.now(),
    ackedBy: [],
  });
  await tx.objectStore("outbox").add({
    messageId: envelope.header.messageId, roomId: envelope.header.roomId,
    pendingDeviceIds: [...new Set(recipientDeviceIds)], attempts: 0, nextAttemptAt: Date.now(),
  });
  room.updatedAt = Date.now();
  await tx.objectStore("rooms").put(room);
  await tx.done;
}

export async function ackReplica(messageId: string, deviceId: string): Promise<number> {
  const db = await database();
  const tx = db.transaction(["envelopes", "outbox", "rooms"], "readwrite");
  const messages = tx.objectStore("envelopes");
  const item = await messages.get(messageId);
  if (!item) throw new Error("未知消息");
  const room = await tx.objectStore("rooms").get(item.roomId);
  if (!room?.members.some((member) => member.deviceId === deviceId) || item.senderDeviceId === deviceId) throw new Error("确认者不在房间中或是原始发送者");
  if (!item.ackedBy.includes(deviceId)) item.ackedBy.push(deviceId);
  await messages.put(item);
  const outbox = tx.objectStore("outbox");
  const queued = await outbox.get(messageId);
  if (queued) {
    queued.pendingDeviceIds = queued.pendingDeviceIds.filter((id) => id !== deviceId);
    if (queued.pendingDeviceIds.length) await outbox.put(queued);
    else await outbox.delete(messageId);
  }
  await tx.done;
  return 1 + item.ackedBy.length;
}

export async function markRoomRead(roomId: string, myDeviceId: string, readableIds: Set<string>): Promise<string[]> {
  const db = await database();
  const room = await db.get("rooms", roomId);
  if (!room || !room.members.some((member) => member.deviceId === myDeviceId)) throw new Error("未知房间");
  const records = await listRoomEnvelopes(roomId);
  const ids: string[] = [];
  const tx = db.transaction(["envelopes", "rooms"], "readwrite");
  for (const record of records) {
    if (record.senderDeviceId === myDeviceId || record.readBy?.includes(myDeviceId) || !readableIds.has(record.messageId)) continue;
    record.readBy = [...(record.readBy ?? []), myDeviceId];
    await tx.objectStore("envelopes").put(record);
    ids.push(record.messageId);
    room.lastReadLamport = Math.max(room.lastReadLamport, record.lamportTimestamp);
  }
  if (ids.length) await tx.objectStore("rooms").put(room);
  await tx.done;
  return ids;
}

export async function ackRead(messageId: string, deviceId: string): Promise<boolean> {
  const db = await database();
  const record = await db.get("envelopes", messageId);
  if (!record) throw new Error("未知消息");
  const room = await db.get("rooms", record.roomId);
  if (!room?.members.some((member) => member.deviceId === deviceId) || record.senderDeviceId === deviceId) throw new Error("已读确认者不在房间中");
  if (record.readBy?.includes(deviceId)) return false;
  await db.put("envelopes", { ...record, readBy: [...(record.readBy ?? []), deviceId] });
  return true;
}

export async function listRoomEnvelopes(roomId: string): Promise<StoredEnvelope[]> {
  const db = await database();
  const records = await db.getAllFromIndex("envelopes", "by-room-lamport", IDBKeyRange.bound([roomId, 0], [roomId, Number.MAX_SAFE_INTEGER]));
  return records.sort((a, b) => a.lamportTimestamp - b.lamportTimestamp || a.senderDeviceId.localeCompare(b.senderDeviceId) || a.senderSequence - b.senderSequence || a.messageId.localeCompare(b.messageId));
}

export async function getEnvelope(messageId: string): Promise<StoredEnvelope | undefined> {
  return (await database()).get("envelopes", messageId);
}

export async function isLocallyDeleted(messageId: string): Promise<boolean> {
  return Boolean(await (await database()).get("settings", `deleted-message:${messageId}`));
}

export async function deleteLocalMessage(messageId: string): Promise<void> {
  const db = await database();
  const record = await db.get("envelopes", messageId);
  if (!record) throw new Error("本机消息不存在");
  const attachments = (await db.getAll("attachments")).filter((item) => item.messageId === messageId);
  const tx = db.transaction(["envelopes", "outbox", "settings", "attachments"], "readwrite");
  await tx.objectStore("settings").put({ key: `deleted-message:${messageId}`, value: true });
  await tx.objectStore("outbox").delete(messageId);
  await tx.objectStore("envelopes").delete(messageId);
  for (const attachment of attachments) await tx.objectStore("attachments").delete(attachment.attachmentId);
  await tx.done;
}

export async function deleteLocalRoomHistory(roomId: string): Promise<number> {
  const records = await listRoomEnvelopes(roomId);
  for (const record of records) await deleteLocalMessage(record.messageId);
  return records.length;
}

export async function listOutbox(): Promise<OutboxItem[]> {
  return (await database()).getAll("outbox");
}

export async function setOutboxRetry(messageId: string, attempts: number, nextAttemptAt: number): Promise<void> {
  const db = await database();
  const item = await db.get("outbox", messageId);
  if (!item) return;
  await db.put("outbox", { ...item, attempts, nextAttemptAt });
}

export async function cancelOutbox(messageId: string, myDeviceId: string): Promise<void> {
  const db = await database();
  const tx = db.transaction(["envelopes", "outbox"], "readwrite");
  const record = await tx.objectStore("envelopes").get(messageId);
  const pending = await tx.objectStore("outbox").get(messageId);
  if (!record || record.senderDeviceId !== myDeviceId || !pending) throw new Error("没有可取消的本机待发消息");
  await tx.objectStore("envelopes").put({ ...record, cancelledAt: Date.now() });
  await tx.objectStore("outbox").delete(messageId);
  await tx.done;
}

export async function saveAttachment(record: AttachmentRecord): Promise<void> {
  if (record.encryptedBytes.byteLength > 20 * 1024 * 1024) throw new Error("附件超过 20 MiB 上限");
  await (await database()).put("attachments", record);
}

export async function getAttachment(attachmentId: string): Promise<AttachmentRecord | undefined> {
  return (await database()).get("attachments", attachmentId);
}

export async function beginAttachmentTransfer(record: Omit<AttachmentTransferRecord, "parts" | "updatedAt">): Promise<AttachmentTransferRecord> {
  const db = await database();
  const existing = await db.get("attachmentTransfers", record.attachmentId);
  if (existing) {
    if (existing.messageId !== record.messageId || existing.sha256 !== record.sha256 || existing.total !== record.total || existing.chunks !== record.chunks) {
      throw new Error("附件恢复信息与新传输冲突");
    }
    return existing;
  }
  const next: AttachmentTransferRecord = { ...record, parts: Array.from({ length: record.chunks }, () => null), updatedAt: Date.now() };
  await db.put("attachmentTransfers", next); return next;
}

export async function saveAttachmentTransferPart(attachmentId: string, index: number, bytes: Uint8Array): Promise<AttachmentTransferRecord> {
  const db = await database(); const record = await db.get("attachmentTransfers", attachmentId);
  if (!record || index < 0 || index >= record.chunks) throw new Error("附件传输分片索引无效");
  const existing = record.parts[index];
  if (existing && !bytes.every((value, offset) => new Uint8Array(existing)[offset] === value)) throw new Error("重复附件分片内容冲突");
  record.parts[index] = bytes.slice().buffer as ArrayBuffer; record.updatedAt = Date.now(); await db.put("attachmentTransfers", record); return record;
}

export async function deleteAttachmentTransfer(attachmentId: string): Promise<void> {
  await (await database()).delete("attachmentTransfers", attachmentId);
}

export async function saveSetting(key: string, value: unknown): Promise<void> {
  await (await database()).put("settings", { key, value });
}

export async function getSetting<T>(key: string): Promise<T | undefined> {
  const record = await (await database()).get("settings", key);
  return record?.value as T | undefined;
}

function encodeBackupBytes(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer); let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  return btoa(binary);
}

function decodeBackupBytes(value: string): ArrayBuffer {
  if (value.length > 3_000_000) throw new Error("备份附件编码过大");
  const bytes = Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
  return bytes.buffer as ArrayBuffer;
}

export async function exportPortableData(): Promise<PortableDataSnapshot> {
  const db = await database();
  return { format: 1, rooms: await db.getAll("rooms"), peers: await db.getAll("peers"), envelopes: await db.getAll("envelopes"),
    outbox: await db.getAll("outbox"), attachments: (await db.getAll("attachments")).map(({ encryptedBytes, ...item }) => ({ ...item, encryptedBase64: encodeBackupBytes(encryptedBytes) })),
    settings: (await db.getAll("settings")).filter((item) => item.key !== "local-device-secret") };
}

export async function importPortableData(input: unknown, myDeviceId: string): Promise<void> {
  const data = input as PortableDataSnapshot;
  if (data?.format !== 1 || !Array.isArray(data.rooms) || !Array.isArray(data.peers) || !Array.isArray(data.envelopes) ||
      !Array.isArray(data.outbox) || !Array.isArray(data.attachments) || !Array.isArray(data.settings) ||
      data.rooms.length > 100 || data.peers.length > 20 || data.envelopes.length > 100_000 || data.attachments.length > 10_000 || data.settings.length > 20_000) {
    throw new Error("本地数据备份结构无效或数量超限");
  }
  const rooms = new Map(data.rooms.map((room) => [room.roomId, room]));
  for (const room of data.rooms) {
    if (!room.roomId || room.members.length < 1 || room.members.length > 4 || !room.members.some((member) => member.deviceId === myDeviceId) ||
        !room.members.every(verifyPublicIdentity) || new Set(room.members.map((member) => member.deviceId)).size !== room.members.length) throw new Error("备份包含无效房间");
  }
  for (const peer of data.peers) if (peer.deviceId !== peer.identity?.deviceId || !verifyPublicIdentity(peer.identity)) throw new Error("备份包含无效好友身份");
  for (const stored of data.envelopes) {
    const room = rooms.get(stored.roomId); const sender = room?.members.find((member) => member.deviceId === stored.senderDeviceId);
    if (!room || !sender || stored.messageId !== stored.envelope?.header?.messageId || !verifyEnvelope(stored.envelope, sender)) throw new Error("备份包含签名无效的消息");
  }
  const attachments = data.attachments.map(({ encryptedBase64, ...item }) => ({ ...item, encryptedBytes: decodeBackupBytes(encryptedBase64) }));
  if (attachments.some((item) => item.encryptedBytes.byteLength > 2 * 1024 * 1024 + 128)) throw new Error("备份包含过大的附件");
  const db = await database(); const tx = db.transaction(["rooms", "peers", "envelopes", "outbox", "attachments", "settings"], "readwrite");
  for (const item of data.rooms) await tx.objectStore("rooms").put(item);
  for (const item of data.peers) await tx.objectStore("peers").put(item);
  for (const item of data.envelopes) await tx.objectStore("envelopes").put(item);
  for (const item of data.outbox) await tx.objectStore("outbox").put(item);
  for (const item of attachments) await tx.objectStore("attachments").put(item);
  for (const item of data.settings) if (typeof item.key === "string" && item.key !== "local-device-secret") await tx.objectStore("settings").put(item);
  await tx.done;
}
