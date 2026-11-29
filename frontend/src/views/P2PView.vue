<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import QRCode from "qrcode";
import { createVault, unlockVault, type VaultRecord } from "../p2p/crypto";
import { identityCode, identityFingerprint } from "../p2p/identity";
import { P2PEngine, type VisibleMessage } from "../p2p/engine";
import { setActiveEngine } from "../p2p/active";
import { exportPortableData, getSetting, importPortableData, listPeers, loadVault, saveRoomDraft, saveSetting, saveVault, setPeerAlias, type PeerRecord, type RoomRecord } from "../p2p/storage";
import { compactSignalCode, decodeCompactSignalCode, decodeSignal, reassembleSignalParts, splitSignalCode } from "../p2p/signal";
import { createEncryptedBackup, openEncryptedBackup } from "../p2p/backup";
import { useUiStore } from "../stores/ui";

const vault = ref<VaultRecord | null>(null);
const ui = useUiStore();
const engine = shallowRef<P2PEngine | null>(null);
const deviceName = ref("");
const passphrase = ref("");
const managedUnlock = ref(false);
const avatar = ref("✦");
const avatars = ["✦", "🌿", "🌙", "🐋", "🦊", "🐈"];
const roomName = ref("四人聊天室");
const rooms = ref<RoomRecord[]>([]);
const roomSummaries = ref<Record<string, { preview: string; unread: number; time: number }>>({});
const peers = ref<PeerRecord[]>([]);
const pairReports = ref<Record<string, string>>({});
const activeRoomId = ref("");
const visibleMessages = ref<VisibleMessage[]>([]);
const draft = ref("");
const searchQuery = ref("");
const replyTarget = ref<VisibleMessage | null>(null);
const inputCode = ref("");
const outputCode = ref("");
const qrImages = ref<string[]>([]);
const qrIndex = ref(0);
const scannedParts = ref<string[]>([]);
const busy = ref(false);
const error = ref("");
const notice = ref("");
const stunText = ref("stun:stun.l.google.com:19302\nstun:stun1.l.google.com:19302");
const showPairing = ref(false);
const video = ref<HTMLVideoElement | null>(null);
let camera: MediaStream | null = null;
let scanTimer = 0;
let recorder: MediaRecorder | null = null;
let microphone: MediaStream | null = null;
const recording = ref(false);
const tab = ref<"messages" | "contacts" | "settings">("messages");
const chatOpen = ref(false);
const addMenuOpen = ref(false);
const myFingerprint = ref("");
const identityQr = ref("");
const pairQr = ref("");
const pairQrExpiresAt = ref(0);
let pairQrTimer = 0;
const pairCompactCode = ref("");
const answerQr = ref("");
const answerCompactCode = ref("");
const pairQrBusy = ref(false);
const cameraOpen = ref(false);
const pairingTargetId = ref("");
const peerFingerprints = ref<Record<string, string>>({});
const aliasDraft = ref<Record<string, string>>({});
const identityInput = ref("");
const scanningIdentityFor = ref("");
const remoteAudio = ref<HTMLAudioElement | null>(null);
const remoteAudioStream = shallowRef<MediaStream | null>(null);
watch(remoteAudio, (element) => { if (element && remoteAudioStream.value) { element.srcObject = remoteAudioStream.value; void element.play().catch(() => {}); } });
watch(tab, (value) => { if (value === "messages") { stopCamera(); void refresh(); } if (value === "settings" && (!pairQr.value || Date.now() >= pairQrExpiresAt.value - 60_000)) void makePairQr(); });

const activeRoom = computed(() => rooms.value.find((room) => room.roomId === activeRoomId.value));
const roomPeers = computed(() => peers.value.filter((peer) => activeRoom.value?.members.some((member) => member.deviceId === peer.deviceId)));
const directPeer = computed(() => activeRoom.value?.kind === "direct" ? roomPeers.value[0] : undefined);
const incomingCalls = computed(() => peers.value.filter((peer) => engine.value?.callFor(peer.deviceId)?.phase === "incoming"));
const filteredMessages = computed(() => visibleMessages.value.filter((message) => !searchQuery.value.trim() || message.body.toLowerCase().includes(searchQuery.value.trim().toLowerCase()) || message.attachmentName?.toLowerCase().includes(searchQuery.value.trim().toLowerCase())));

function localSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

function connectionLabel(room: RoomRecord): string {
  const others = room.members.filter((member) => member.deviceId !== engine.value?.session.publicIdentity.deviceId);
  if (others.some((member) => engine.value?.links.get(member.deviceId)?.ready && engine.value?.authFor(member.deviceId)?.trusted)) return "已连接";
  if (others.some((member) => ["connecting", "reconnecting"].includes(engine.value?.links.get(member.deviceId)?.status ?? ""))) return "正在恢复连接";
  if (others.some((member) => peers.value.find((peer) => peer.deviceId === member.deviceId)?.verifiedAt)) return "需要重新连接";
  return "暂未连接";
}

function avatarFor(name: string): string { return name.trim().slice(0, 1).toUpperCase() || "A"; }

function roomLabel(room: RoomRecord): string {
  if (room.kind !== "direct" || !engine.value) return room.name;
  const other = room.members.find((member) => member.deviceId !== engine.value!.session.publicIdentity.deviceId);
  return peers.value.find((peer) => peer.deviceId === other?.deviceId)?.alias || other?.name || room.name;
}

async function refresh(): Promise<void> {
  if (!engine.value) return;
  rooms.value = await engine.value.rooms();
  roomSummaries.value = Object.fromEntries(await Promise.all(rooms.value.map(async (room) => {
    const items = await engine.value!.messages(room.roomId);
    const latest = items.at(-1);
    return [room.roomId, { preview: latest?.body || latest?.attachmentName || "暂无消息", unread: items.filter((item) => item.senderId !== engine.value!.session.publicIdentity.deviceId && item.lamport > room.lastReadLamport && item.body !== "[无法解密或密钥缺失]").length, time: latest?.createdAt ?? room.updatedAt }] as const;
  })));
  peers.value = await listPeers();
  for (const peer of peers.value) if (aliasDraft.value[peer.deviceId] === undefined) aliasDraft.value[peer.deviceId] = peer.alias ?? "";
  peerFingerprints.value = Object.fromEntries(await Promise.all(peers.value.map(async (peer) => [peer.deviceId, await identityFingerprint(peer.identity)] as const)));
  if (!activeRoomId.value && rooms.value.length) activeRoomId.value = rooms.value[0].roomId;
  if (activeRoomId.value) {
    visibleMessages.value = await engine.value.messages(activeRoomId.value);
    if (tab.value === "messages" && chatOpen.value) void engine.value.readRoom(activeRoomId.value).catch((reason: unknown) => { error.value = reason instanceof Error ? reason.message : String(reason); });
  }
  if (pairingTargetId.value) {
    const directRoom = rooms.value.find((room) => room.kind === "direct" && room.members.some((member) => member.deviceId === pairingTargetId.value));
    if (directRoom && engine.value.authFor(pairingTargetId.value)?.trusted) {
      activeRoomId.value = directRoom.roomId;
      chatOpen.value = true;
      pairingTargetId.value = "";
      answerQr.value = "";
      pairQr.value = "";
      pairQrExpiresAt.value = 0;
      pairCompactCode.value = "";
      tab.value = "messages";
    }
  }
}

async function run(action: () => Promise<void>): Promise<void> {
  busy.value = true; error.value = ""; notice.value = "";
  try { await action(); await refresh(); }
  catch (reason) { error.value = reason instanceof Error ? reason.message : String(reason); }
  finally { busy.value = false; }
}

function urls(): string[] {
  const list = stunText.value.split(/[\n,]+/).map((item) => item.trim()).filter(Boolean);
  if (list.length > 8) throw new Error("最多配置 8 个 STUN 节点");
  return list;
}

function activate(session: Awaited<ReturnType<typeof unlockVault>>): void {
  engine.value?.close();
  engine.value = new P2PEngine(session, urls());
  setActiveEngine(engine.value);
  engine.value.onChange = () => { void refresh().catch((reason: unknown) => { error.value = reason instanceof Error ? reason.message : String(reason); }); };
  engine.value.onError = (message) => { error.value = message; };
  engine.value.onRemoteAudio = (_deviceId, stream) => { remoteAudioStream.value = stream; void nextTick(() => { if (remoteAudio.value) { remoteAudio.value.srcObject = stream; void remoteAudio.value.play().catch(() => {}); } }); };
  passphrase.value = "";
  window.clearTimeout(pairQrTimer);
  pairQr.value = ""; pairQrExpiresAt.value = 0; pairCompactCode.value = ""; answerQr.value = ""; answerCompactCode.value = "";
  void identityFingerprint(session.publicIdentity).then((value) => { myFingerprint.value = value; });
  void QRCode.toDataURL(identityCode(session.publicIdentity), { width: 280, margin: 2, errorCorrectionLevel: "M" }).then((value) => { identityQr.value = value; });
  void refresh();
}

function createDevice(): void { void run(async () => {
  if (!deviceName.value.trim()) throw new Error("请输入昵称");
  const secret = localSecret();
  const result = await createVault(deviceName.value.trim(), secret);
  await saveVault(result.record);
  await saveSetting("local-device-secret", secret);
  managedUnlock.value = true;
  await saveSetting("profile-avatar", avatar.value);
  vault.value = result.record;
  activate(result.session);
}); }

function unlockDevice(): void { void run(async () => {
  vault.value = (await loadVault()) ?? vault.value;
  if (!vault.value) throw new Error("没有本地设备");
  const secret = await getSetting<string>("local-device-secret");
  activate(await unlockVault(vault.value, secret ?? passphrase.value));
}); }

function lockDevice(): void {
  if (recorder?.state === "recording") { recorder.onstop = null; recorder.stop(); }
  microphone?.getTracks().forEach((track) => track.stop()); microphone = null; recording.value = false;
  stopCamera(); engine.value?.close(); engine.value = null;
  setActiveEngine(null);
  visibleMessages.value = []; outputCode.value = ""; qrImages.value = [];
  window.clearTimeout(pairQrTimer);
  pairQr.value = ""; pairQrExpiresAt.value = 0; answerQr.value = ""; pairingTargetId.value = "";
  notice.value = "设备已锁定，重新打开后需重新交换连接码";
}

function addRoom(): void { void run(async () => {
  const chosen = window.prompt("群聊名称", roomName.value)?.trim();
  if (!chosen) return;
  roomName.value = chosen;
  const room = await engine.value!.createRoom(chosen);
  activeRoomId.value = room.roomId;
  chatOpen.value = true; addMenuOpen.value = false;
}); }

function send(): void { void run(async () => {
  if (!activeRoomId.value) throw new Error("请先创建或加入房间");
  await engine.value!.sendText(activeRoomId.value, draft.value, replyTarget.value?.id);
  draft.value = "";
  await saveRoomDraft(activeRoomId.value, "");
  replyTarget.value = null;
}); }

function revokeMessage(messageId: string): void { void run(async () => { await engine.value!.revoke(activeRoomId.value, messageId); }); }
function reactMessage(messageId: string, emoji: string): void { void run(async () => { await engine.value!.react(activeRoomId.value, messageId, emoji); }); }
function retryMessage(messageId: string): void { void run(async () => { await engine.value!.retryMessage(messageId); notice.value = "已尝试重发；等待对端确认送达"; }); }
function cancelPending(messageId: string): void { void run(async () => { await engine.value!.cancelPending(messageId); notice.value = "已停止后续重发；已到达对方设备的副本无法收回"; }); }
function copyMessage(body: string): void { void run(async () => { await navigator.clipboard.writeText(body); notice.value = "消息已复制"; }); }
function deleteMessage(messageId: string): void { if (!window.confirm("只删除本机这条消息及附件副本？其他设备已保存的内容不会删除。")) return; void run(async () => { await engine.value!.deleteMessageLocally(messageId); notice.value = "已删除本机消息"; }); }
function deleteChatHistory(): void { if (!activeRoomId.value || !window.confirm("删除本机当前会话的全部聊天记录和待发消息？此操作无法从本机撤销。")) return; void run(async () => { const count = await engine.value!.deleteRoomHistoryLocally(activeRoomId.value); notice.value = `已从本机删除 ${count} 条记录`; }); }

function sendFile(event: Event): void { void run(async () => {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0]; input.value = "";
  if (!file || !activeRoomId.value) throw new Error("请选择房间和文件");
  await engine.value!.sendAttachment(activeRoomId.value, file);
  notice.value = "附件已在本机加密保存，正在向在线成员传输密文";
}); }

function downloadFile(messageId: string): void { void run(async () => {
  const result = await engine.value!.attachmentBlob(messageId);
  const url = URL.createObjectURL(result.blob);
  if (result.blob.type.startsWith("audio/")) {
    const audio = new Audio(url);
    audio.addEventListener("ended", () => URL.revokeObjectURL(url), { once: true });
    audio.addEventListener("error", () => URL.revokeObjectURL(url), { once: true });
    await audio.play(); return;
  }
  const link = document.createElement("a"); link.href = url; link.download = result.name; link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}); }

function toggleRecording(): void { void run(async () => {
  if (recorder?.state === "recording") { recorder.stop(); recording.value = false; return; }
  if (!activeRoomId.value || typeof MediaRecorder === "undefined") throw new Error("请先选择房间，并使用支持录音的浏览器");
  microphone = await navigator.mediaDevices.getUserMedia({ audio: true });
  const mime = ["audio/webm", "audio/mp4"].find((type) => MediaRecorder.isTypeSupported(type));
  recorder = new MediaRecorder(microphone, mime ? { mimeType: mime } : undefined);
  const parts: BlobPart[] = [];
  recorder.ondataavailable = (event) => { if (event.data.size) parts.push(event.data); };
  recorder.onstop = () => {
    microphone?.getTracks().forEach((track) => track.stop()); microphone = null;
    const type = recorder?.mimeType || "audio/webm";
    const extension = type.includes("mp4") ? "m4a" : "webm";
    const file = new File(parts, `voice-${Date.now()}.${extension}`, { type });
    void run(async () => { await engine.value!.sendAttachment(activeRoomId.value, file); notice.value = "语音消息已加密并开始同步"; });
  };
  recorder.start(); recording.value = true;
}); }

async function showCode(code: string): Promise<void> {
  outputCode.value = code;
  const signal = await decodeSignal(code);
  try {
    const parts = await splitSignalCode(code, signal.pairingId);
    qrImages.value = await Promise.all(parts.map((part) => QRCode.toDataURL(part, { width: 280, margin: 2, errorCorrectionLevel: "M" })));
    qrIndex.value = 0;
    notice.value = parts.length > 1 ? `连接码共 ${parts.length} 个二维码，逐张展示给对方扫描` : "请让对方扫描二维码或安全地交换文本连接码";
  } catch {
    qrImages.value = [];
    notice.value = "连接码超过二维码容量，请使用文本或本地文件交换";
  }
}

function makePairQr(): void {
  if (!engine.value || pairQrBusy.value) return;
  pairQrBusy.value = true;
  window.clearTimeout(pairQrTimer);
  pairQr.value = "";
  pairQrExpiresAt.value = 0;
  error.value = "";
  void (async () => {
    try {
      const code = await engine.value!.offer();
      const expiresAt = (await decodeSignal(code)).expiresAt;
      pairCompactCode.value = await compactSignalCode(code);
      pairQr.value = await QRCode.toDataURL(pairCompactCode.value, { width: 1000, margin: 4, errorCorrectionLevel: "L" });
      pairQrExpiresAt.value = expiresAt;
      pairQrTimer = window.setTimeout(() => { if (tab.value === "settings" && engine.value) makePairQr(); }, Math.max(0, expiresAt - Date.now() - 60_000));
    } catch (reason) { error.value = reason instanceof Error ? reason.message : String(reason); }
    finally { pairQrBusy.value = false; }
  })();
}

function handleScannedPair(value: string): void { void run(async () => {
  const code = await decodeCompactSignalCode(value);
  const signal = await decodeSignal(code);
  if (signal.kind === "offer") {
    const answer = await engine.value!.answerScanned(code);
    pairingTargetId.value = signal.from.deviceId;
    answerCompactCode.value = await compactSignalCode(answer);
    answerQr.value = await QRCode.toDataURL(answerCompactCode.value, { width: 1000, margin: 4, errorCorrectionLevel: "L" });
    tab.value = "contacts";
    notice.value = `已扫描 ${signal.from.name}，请让对方扫描屏幕上的应答二维码；随后双方将自动认证并进入私聊`;
  } else {
    const peer = await engine.value!.finishScanned(code);
    pairingTargetId.value = peer.deviceId;
    notice.value = `已扫描 ${peer.name} 的应答，正在建立加密连接`;
  }
}); }

function makeOffer(): void { outputCode.value = ""; qrImages.value = []; void run(async () => { await showCode(await engine.value!.offer(activeRoomId.value || undefined)); }); }
function acceptOffer(): void { outputCode.value = ""; qrImages.value = []; void run(async () => { await showCode(await engine.value!.answer(inputCode.value)); inputCode.value = ""; }); }
function acceptAnswer(): void { void run(async () => {
  const peer = await engine.value!.finish(inputCode.value);
  inputCode.value = ""; notice.value = `已接收 ${peer.name} 的应答；请等待连接并当面核对指纹`;
}); }

function trust(deviceId: string): void { void run(async () => {
  await engine.value!.trustPeer(deviceId);
  notice.value = "已验证本次连接与设备身份，并保存信任记录";
}); }

function trustCode(deviceId: string): void { void run(async () => {
  await engine.value!.trustByIdentityCode(deviceId, identityInput.value.trim());
  identityInput.value = "";
  notice.value = "二维码身份与当前连接一致，已信任设备";
}); }

function direct(deviceId: string): void { void run(async () => {
  const room = await engine.value!.createDirect(deviceId);
  activeRoomId.value = room.roomId;
  tab.value = "messages";
  chatOpen.value = true;
}); }

function startCall(): void { void run(async () => {
  if (!activeRoom.value || !directPeer.value) throw new Error("请先打开已认证的私聊");
  await engine.value!.startCall(activeRoom.value.roomId, directPeer.value.deviceId);
  notice.value = "正在呼叫，请等待对方接听";
}); }

function acceptCall(deviceId: string): void { void run(async () => {
  const room = rooms.value.find((item) => item.kind === "direct" && item.members.some((member) => member.deviceId === deviceId));
  if (room) { activeRoomId.value = room.roomId; tab.value = "messages"; }
  await engine.value!.acceptCall(deviceId);
  notice.value = "语音通话已接通";
}); }

function endCall(deviceId: string): void { void run(async () => {
  await engine.value!.endCall(deviceId);
  remoteAudioStream.value = null;
  if (remoteAudio.value) remoteAudio.value.srcObject = null;
  notice.value = "通话已结束";
}); }

function revokePeer(deviceId: string): void { void run(async () => {
  await engine.value!.revokeTrust(deviceId);
  notice.value = "已撤销信任；重新认证前不能收发消息";
}); }

function saveAlias(deviceId: string): void { void run(async () => { await setPeerAlias(deviceId, aliasDraft.value[deviceId] ?? ""); notice.value = "设备备注已保存"; }); }

function copyFingerprint(): void { void run(async () => {
  await navigator.clipboard.writeText(myFingerprint.value);
  notice.value = "本机身份指纹已复制";
}); }

function scanIdentity(deviceId: string): void {
  scanningIdentityFor.value = deviceId;
  startCamera();
}

function invite(deviceId: string): void { void run(async () => {
  await engine.value!.invite(activeRoomId.value, deviceId);
  notice.value = "已通过端到端连接发送加密房间密钥";
}); }

function restart(deviceId: string): void { outputCode.value = ""; qrImages.value = []; void run(async () => { await showCode(await engine.value!.restartOffer(deviceId)); showPairing.value = true; }); }
function removeMember(deviceId: string): void { void run(async () => {
  await engine.value!.removeMember(activeRoomId.value, deviceId);
  notice.value = "成员已从本机房间名单移除，房间密钥已轮换；离线成员要在重新连接后才能收到更新";
}); }
function inspectPath(deviceId: string): void { void run(async () => {
  const pair = await engine.value!.links.get(deviceId)?.selectedCandidatePair();
  pairReports.value = { ...pairReports.value, [deviceId]: pair ? `${pair.localType} ↔ ${pair.remoteType} · ${pair.protocol} · RTT ${pair.rttMs ?? '未知'} ms` : "尚无选中的实际连接路径" };
}); }

function chooseRoom(roomId: string): void { activeRoomId.value = roomId; draft.value = rooms.value.find((room) => room.roomId === roomId)?.draft ?? ""; chatOpen.value = true; replyTarget.value = null; searchQuery.value = ""; void refresh(); }
function closeChat(): void { chatOpen.value = false; replyTarget.value = null; searchQuery.value = ""; }
function pinRoom(room: RoomRecord): void { void run(async () => { await engine.value!.pinRoom(room.roomId, !room.pinnedAt); }); }
let draftTimer = 0;
watch(draft, (value) => { window.clearTimeout(draftTimer); if (activeRoomId.value) draftTimer = window.setTimeout(() => { void saveRoomDraft(activeRoomId.value, value); }, 350); });

function exportBackup(): void { void run(async () => {
  if (!engine.value) return;
  const password = window.prompt("设置备份口令（至少 12 个字符）。恢复时必须使用同一口令：") ?? "";
  const local = await getSetting<string>("local-device-secret");
  if (!local) throw new Error("当前是旧版设备，请先完成数据迁移后再导出 Aether 2.0 备份");
  const data = await createEncryptedBackup(engine.value.session.encryptedRecord(), local, password, await exportPortableData());
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a"); link.href = url; link.download = "aether-encrypted-device-backup.json"; link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000); notice.value = "加密备份已导出，请离线保管备份口令";
}); }

function importBackup(event: Event): void { void run(async () => {
  const file = (event.target as HTMLInputElement).files?.[0];
  if (!file || file.size > 200 * 1024 * 1024) throw new Error("备份文件无效或超过 200 MiB");
  const parsed = JSON.parse(await file.text()) as unknown;
  if ((parsed as { format?: string }).format === "aether-backup-v2") {
    const password = window.prompt("输入此备份的备份口令：") ?? "";
    const restored = await openEncryptedBackup(parsed, password);
    await unlockVault(restored.vault, restored.localSecret).then((session) => session.lock());
    await saveVault(restored.vault); await saveSetting("local-device-secret", restored.localSecret);
    if (restored.data) await importPortableData(restored.data, restored.vault.publicIdentity.deviceId);
    vault.value = restored.vault;
    managedUnlock.value = true;
    activate(await unlockVault(restored.vault, restored.localSecret)); notice.value = "备份已恢复"; return;
  }
  const record = parsed as VaultRecord;
  await unlockVault(record, passphrase.value).then((session) => session.lock());
  await saveVault(record); vault.value = record; notice.value = "旧版备份已导入，请输入原设备口令解锁";
}); }

async function scanFrame(): Promise<void> {
  if (!camera || !video.value || video.value.readyState < 2) return;
  const canvas = document.createElement("canvas");
  canvas.width = video.value.videoWidth; canvas.height = video.value.videoHeight;
  if (!canvas.width || !canvas.height) return;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return;
  context.drawImage(video.value, 0, 0);
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
  const jsQR = (await import("jsqr")).default;
  const result = jsQR(pixels.data, pixels.width, pixels.height);
  if (!result) return;
  const value = result.data.trim();
  if (value.startsWith("aether-qr1:")) { stopCamera(); handleScannedPair(value); return; }
  if (value.startsWith("aether-id1:")) {
    stopCamera();
    if (!scanningIdentityFor.value) { identityInput.value = value; notice.value = "已扫描身份二维码；请在联系人中选择对应设备"; return; }
    const peerId = scanningIdentityFor.value; scanningIdentityFor.value = "";
    trustCodeFromScan(peerId, value); return;
  }
  if (value.startsWith("aether1:")) { inputCode.value = value; stopCamera(); notice.value = "已扫描完整连接码"; return; }
  if (!value.startsWith("aether-part1.") || scannedParts.value.includes(value)) return;
  scannedParts.value.push(value);
  const reassembled = await reassembleSignalParts(scannedParts.value);
  notice.value = `已扫描 ${reassembled.received}/${reassembled.total} 张二维码`;
  if (reassembled.complete && reassembled.code) { inputCode.value = reassembled.code; stopCamera(); notice.value = "连接码已重组并校验"; }
}

function trustCodeFromScan(deviceId: string, code: string): void { void run(async () => {
  await engine.value!.trustByIdentityCode(deviceId, code);
  notice.value = "身份二维码已核对，当前加密连接已认证";
}); }

function startCamera(): void { void run(async () => {
  cameraOpen.value = true;
  try {
    await nextTick();
    camera = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
    if (!video.value) throw new Error("摄像头界面不可用");
    video.value.srcObject = camera; await video.value.play();
    scanTimer = window.setInterval(() => { void scanFrame().catch((reason: unknown) => { error.value = reason instanceof Error ? reason.message : String(reason); }); }, 350);
  } catch (reason) { stopCamera(); throw reason; }
}); }

function stopCamera(): void {
  window.clearInterval(scanTimer); camera?.getTracks().forEach((track) => track.stop()); camera = null;
  if (video.value) video.value.srcObject = null;
  cameraOpen.value = false;
}

function copyCode(): void { void run(async () => { await navigator.clipboard.writeText(outputCode.value); notice.value = "连接码已复制"; }); }

onMounted(async () => {
  document.addEventListener("visibilitychange", refreshPairQrAfterResume);
  try {
    vault.value = (await loadVault()) ?? null;
    avatar.value = (await getSetting<string>("profile-avatar")) ?? avatar.value;
    stunText.value = (await getSetting<string>("stun-urls")) ?? stunText.value;
    const lastHealthy = await getSetting<string[]>("stun-last-success");
    if (lastHealthy?.length) stunText.value = [...new Set([...lastHealthy, ...urls()])].slice(0, 8).join("\n");
    const secret = await getSetting<string>("local-device-secret");
    managedUnlock.value = Boolean(secret);
    if (vault.value && secret) activate(await unlockVault(vault.value, secret));
  } catch (reason) { error.value = reason instanceof Error ? reason.message : String(reason); }
});
function refreshPairQrAfterResume(): void {
  if (!document.hidden && tab.value === "settings" && engine.value && Date.now() >= pairQrExpiresAt.value - 60_000) makePairQr();
}
onBeforeUnmount(() => { document.removeEventListener("visibilitychange", refreshPairQrAfterResume); window.clearTimeout(pairQrTimer); window.clearTimeout(draftTimer); stopCamera(); if (recorder?.state === "recording") { recorder.onstop = null; recorder.stop(); } microphone?.getTracks().forEach((track) => track.stop()); engine.value?.close(); setActiveEngine(null); });
</script>

<template>
  <section class="aether">
    <div v-if="!engine" class="onboarding">
      <div class="logo">A</div><h1>{{ vault ? "欢迎回来" : "开始使用 Aether" }}</h1>
      <p>{{ vault ? "正在打开你的本地聊天数据" : "聊天和密钥只保存在你的设备中" }}</p>
      <template v-if="!vault">
        <div class="avatar-picker"><button v-for="item in avatars" :key="item" :class="{ selected: avatar === item }" @click="avatar = item">{{ item }}</button></div>
        <input v-model="deviceName" placeholder="你的昵称" maxlength="32" autocomplete="nickname" />
        <button class="primary wide" :disabled="busy || !deviceName.trim()" @click="createDevice">进入 Aether</button>
        <label class="link-button">从加密备份恢复<input type="file" accept="application/json,.json" @change="importBackup" /></label>
      </template>
      <template v-else>
        <p v-if="busy">正在安全地打开…</p>
        <template v-else>
          <input v-if="!managedUnlock" v-model="passphrase" type="password" placeholder="旧版设备口令" autocomplete="current-password" />
          <button class="primary wide" @click="unlockDevice">{{ managedUnlock ? '打开本机数据' : '解锁旧版数据' }}</button>
        </template>
      </template>
      <p v-if="error" class="banner error" role="alert">{{ error }}</p>
    </div>

    <template v-else>
      <header v-if="!chatOpen" class="page-head"><h1>{{ tab === "messages" ? "消息" : tab === "contacts" ? "通讯录" : "我" }}</h1><button v-if="tab === 'messages'" class="icon-btn" aria-label="打开添加菜单" @click="addMenuOpen = !addMenuOpen">＋</button></header>
      <div v-if="addMenuOpen && !chatOpen" class="add-menu"><button @click="tab='contacts'; addMenuOpen=false; startCamera()">扫一扫</button><button @click="tab='contacts'; addMenuOpen=false">添加好友</button><button @click="addRoom">发起群聊</button></div>
      <p v-if="error" class="banner error" role="alert">{{ error }}</p><p v-if="notice" class="banner notice" role="status">{{ notice }}</p>

      <div v-if="cameraOpen" class="scanner"><video ref="video" class="camera" playsinline muted></video><div class="scan-frame"></div><p>将二维码放入框内</p><button @click="stopCamera">取消</button></div>
      <div v-for="peer in incomingCalls" :key="peer.deviceId" class="call-banner"><strong>{{ peer.alias || peer.identity.name }} 发来通话</strong><button @click="acceptCall(peer.deviceId)">接听</button><button @click="endCall(peer.deviceId)">拒绝</button></div>

      <main v-if="tab === 'messages' && !chatOpen" class="page conversation-list">
        <label class="search"><span>⌕</span><input v-model="searchQuery" placeholder="搜索聊天记录" /></label>
        <div v-if="!rooms.length" class="empty"><div>💬</div><h2>还没有聊天</h2><p>点右上角 ＋ 添加好友或发起群聊</p></div>
        <article v-for="room in rooms.filter((item) => !searchQuery || roomLabel(item).includes(searchQuery) || roomSummaries[item.roomId]?.preview.includes(searchQuery))" :key="room.roomId" class="conversation" @click="chooseRoom(room.roomId)">
          <div class="avatar">{{ room.kind === "direct" ? avatarFor(roomLabel(room)) : "群" }}</div>
          <div class="conversation-body"><div><strong>{{ roomLabel(room) }}</strong><time>{{ new Date(roomSummaries[room.roomId]?.time ?? room.updatedAt).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}) }}</time></div><p><span v-if="room.draft" class="draft">[草稿] </span>{{ room.draft || roomSummaries[room.roomId]?.preview || "暂无消息" }}</p></div>
          <span v-if="roomSummaries[room.roomId]?.unread" class="badge">{{ roomSummaries[room.roomId]?.unread }}</span><span v-if="room.pinnedAt" class="pin">⌃</span>
        </article>
      </main>

      <main v-if="tab === 'messages' && chatOpen && activeRoom" class="chat-panel">
        <header class="chat-head"><button aria-label="返回消息列表" @click="closeChat">‹</button><div><h2>{{ roomLabel(activeRoom) }}</h2><span>{{ directPeer && engine.callFor(directPeer.deviceId) ? (engine.callFor(directPeer.deviceId)?.phase === 'active' ? '通话中' : '呼叫中') : connectionLabel(activeRoom) }}</span></div><button v-if="directPeer && !engine.callFor(directPeer.deviceId)" aria-label="语音通话" :disabled="!engine.links.get(directPeer.deviceId)?.ready" @click="startCall">☎</button><button v-if="directPeer && engine.callFor(directPeer.deviceId)" aria-label="挂断" @click="endCall(directPeer.deviceId)">✕</button><details><summary>•••</summary><div class="chat-menu"><button @click="pinRoom(activeRoom)">{{ activeRoom.pinnedAt ? "取消置顶" : "置顶会话" }}</button><button @click="deleteChatHistory">清空本地记录</button></div></details></header>
        <audio v-if="directPeer && engine.callFor(directPeer.deviceId)" ref="remoteAudio" controls autoplay playsinline aria-label="对方语音"></audio>
        <label class="chat-search"><input v-model="searchQuery" placeholder="搜索当前聊天" /></label>
        <div class="messages">
          <div v-if="!filteredMessages.length" class="empty small"><p>这里还没有消息</p></div>
          <article v-for="message in filteredMessages" :key="message.id" class="message-row" :class="{ mine: message.senderId === engine.session.publicIdentity.deviceId }">
            <div class="mini-avatar">{{ avatarFor(message.sender) }}</div><div class="message-stack"><small v-if="activeRoom.kind !== 'direct'">{{ message.sender }}</small><div class="bubble" :class="{ attachment: message.attachmentId }">
              <span v-if="!message.attachmentId">{{ message.body }}</span><button v-else :disabled="!message.attachmentReady" @click="downloadFile(message.id)">{{ message.attachmentReady ? (message.kind === "voice" ? "▶ 语音消息" : "下载 " + message.attachmentName) : `正在接收${engine.transferProgress(message.id) === null ? '…' : ` ${engine.transferProgress(message.id)}%`}` }}</button>
            </div><small class="message-state">{{ new Date(message.createdAt).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}) }}<template v-if="message.senderId === engine.session.publicIdentity.deviceId"> · {{ message.deliveryState === "已送达" || message.deliveryState === "已读" ? "已送达" : message.deliveryState === "等待发送" ? "等待连接" : message.deliveryState || "发送中" }}</template></small>
            <details v-if="!message.deleted" class="message-actions"><summary>操作</summary><div><button @click="replyTarget=message">回复</button><button v-if="!message.attachmentId" @click="copyMessage(message.body)">复制</button><button @click="reactMessage(message.id, '👍')">👍</button><button @click="deleteMessage(message.id)">删除</button><button v-if="message.senderId === engine.session.publicIdentity.deviceId" @click="revokeMessage(message.id)">撤回</button><button v-if="message.senderId === engine.session.publicIdentity.deviceId && message.deliveryState === '等待发送'" @click="retryMessage(message.id)">重试</button><button v-if="message.senderId === engine.session.publicIdentity.deviceId && message.deliveryState === '等待发送'" @click="cancelPending(message.id)">取消发送</button></div></details></div>
          </article>
        </div>
        <div v-if="replyTarget" class="reply">回复 {{ replyTarget.sender }}：{{ replyTarget.body }} <button @click="replyTarget=null">×</button></div>
        <footer v-if="!activeRoom.removedAt" class="composer"><button :class="{ recording }" @click="toggleRecording">{{ recording ? "■" : "●" }}</button><textarea v-model="draft" placeholder="输入消息" rows="1"></textarea><label class="attach">＋<input type="file" accept="image/*,audio/*,.pdf,.txt,.zip" @change="sendFile" /></label><button class="send" :disabled="busy || !draft.trim()" @click="send">发送</button></footer>
        <p v-else class="banner error">你已不在这个群聊中，历史记录仍保留在本机。</p>
      </main>

      <main v-if="tab === 'contacts' && !chatOpen" class="page">
        <section class="quick-actions"><button @click="startCamera"><span>▣</span><div><strong>扫一扫</strong><small>扫描好友的连接二维码</small></div></button><button @click="showPairing=!showPairing"><span>⌨</span><div><strong>使用连接码</strong><small>摄像头不可用时使用</small></div></button></section>
        <section v-if="answerQr" class="pair-step"><h2>请让对方扫描此二维码</h2><img class="qr pair-qr" :src="answerQr" :data-code="answerCompactCode" alt="本机应答二维码" /><p>扫描完成后会自动进入聊天</p></section>
        <section v-if="showPairing" class="pair-step"><h2>连接码</h2><button class="primary" :disabled="busy" @click="makeOffer">生成我的连接码</button><textarea v-model="inputCode" rows="4" placeholder="粘贴好友发来的连接码"></textarea><button :disabled="!inputCode" @click="acceptOffer">继续连接</button><button :disabled="!inputCode" @click="acceptAnswer">完成连接</button><template v-if="outputCode"><textarea :value="outputCode" readonly rows="4" aria-label="本机连接码"></textarea><button @click="copyCode">复制我的连接码</button></template><details><summary>高级网络设置</summary><textarea v-model="stunText" rows="2" aria-label="STUN 地址，每行一个" @change="saveSetting('stun-urls', stunText)"></textarea></details></section>
        <h2 class="section-title">好友</h2><div v-if="!peers.length" class="empty small"><p>添加好友后会显示在这里</p></div>
        <article v-for="peer in peers" :key="peer.deviceId" class="contact"><div class="avatar">{{ avatarFor(peer.alias || peer.identity.name) }}</div><div><strong>{{ peer.alias || peer.identity.name }}</strong><small>{{ engine.links.get(peer.deviceId)?.ready ? "已连接" : "暂未连接" }}</small></div><button v-if="peer.verifiedAt && !peer.revokedAt" @click="direct(peer.deviceId)">发消息</button><details><summary>•••</summary><div class="contact-menu"><input v-model="aliasDraft[peer.deviceId]" placeholder="好友备注" /><button @click="saveAlias(peer.deviceId)">保存备注</button><button v-if="engine.links.get(peer.deviceId)?.ready" @click="inspectPath(peer.deviceId)">连接诊断</button><button v-if="engine.authFor(peer.deviceId)?.trusted && activeRoom?.kind === 'group' && !activeRoom.members.some((member) => member.deviceId === peer.deviceId)" @click="invite(peer.deviceId)">邀请加入当前群聊</button><button v-if="activeRoom?.kind === 'group' && activeRoom.ownerDeviceId === engine.session.publicIdentity.deviceId && activeRoom.members.some((member) => member.deviceId === peer.deviceId)" @click="removeMember(peer.deviceId)">移出当前群聊</button><button v-if="peer.verifiedAt && !engine.links.get(peer.deviceId)?.ready" @click="restart(peer.deviceId)">重新连接</button><button v-if="peer.verifiedAt" class="danger-text" @click="revokePeer(peer.deviceId)">删除好友</button></div></details>
          <div v-if="engine.authFor(peer.deviceId)?.proofVerified && !engine.authFor(peer.deviceId)?.trusted" class="verify"><p>请当面核对双方验证码</p><strong class="sas">{{ engine.authFor(peer.deviceId)?.sas }}</strong><button class="primary" @click="trust(peer.deviceId)">验证码一致，确认添加</button><button @click="scanIdentity(peer.deviceId)">扫描身份二维码</button><textarea v-model="identityInput" placeholder="或粘贴好友身份码"></textarea><button :disabled="!identityInput" @click="trustCode(peer.deviceId)">核对身份码</button></div></article>
      </main>

      <main v-if="tab === 'settings' && !chatOpen" class="page me-page">
        <section class="profile"><div class="avatar large">{{ avatar }}</div><div><h2>{{ engine.session.publicIdentity.name }}</h2><p>Aether 本地身份</p></div></section>
        <section class="settings-group"><details open><summary>我的连接二维码</summary><p>让好友在“通讯录 → 扫一扫”中扫描</p><p v-if="pairQrBusy">正在准备…</p><img v-if="pairQr" class="qr pair-qr" :src="pairQr" :data-code="pairCompactCode" alt="本机添加设备二维码" /><div class="button-row"><button @click="makePairQr">刷新二维码</button><button @click="startCamera">扫描好友应答</button></div></details></section>
        <section class="settings-group"><details><summary>隐私与安全</summary><p>身份指纹用于在需要时人工核对好友身份。</p><p class="fingerprint">{{ myFingerprint }}</p><button @click="copyFingerprint">复制指纹</button><img v-if="identityQr" class="qr small-qr" :src="identityQr" alt="本机公开身份二维码" /><button @click="lockDevice">锁定本机</button></details><details><summary>数据备份与恢复</summary><p>导出的加密备份包含设备身份、好友、会话、密文消息与本地附件。浏览器可能清理本地数据，请定期备份。</p><button @click="exportBackup">导出完整加密备份</button><label class="link-button">导入备份<input type="file" accept="application/json,.json" @change="importBackup" /></label></details><details><summary>通用设置</summary><button @click="ui.toggleTheme()">切换为{{ ui.isDark ? '浅色' : '深色' }}模式</button><RouterLink to="/network-test">高级设置与网络诊断</RouterLink></details><details><summary>关于 Aether</summary><p>Aether 2.0 · 纯前端端到端加密 P2P 聊天</p><p>无服务器架构无法保证所有网络都能直连。</p></details></section>
      </main>

      <nav v-if="!chatOpen" class="bottom-nav" aria-label="主导航"><button :class="{ active: tab==='messages' }" @click="tab='messages'"><span>◉</span>消息</button><button :class="{ active: tab==='contacts' }" @click="tab='contacts'"><span>♙</span>通讯录</button><button :class="{ active: tab==='settings' }" @click="tab='settings'"><span>●</span>我</button></nav>
    </template>
  </section>
</template>

<style scoped>
.aether{width:min(720px,100%);min-height:100%;margin:auto;color:var(--ae-text);background:var(--ae-bg)}button,input,textarea{font:inherit}button{border:0;background:none;color:inherit}.page-head{height:60px;padding:0 18px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid var(--ae-border);background:var(--ae-bg)}.page-head h1{font-size:23px}.icon-btn{font-size:30px;padding:5px 10px}.page{padding-bottom:84px}.banner{margin:10px 16px;padding:10px 13px;border-radius:8px;font-size:13px}.error{color:var(--ae-danger);background:color-mix(in srgb,var(--ae-danger) 12%,transparent)}.notice{color:var(--ae-accent);background:var(--ae-accent-soft)}.onboarding{min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:32px 24px;text-align:center}.onboarding .logo{display:grid;place-items:center;width:72px;height:72px;border-radius:18px;background:var(--ae-accent);color:var(--ae-accent-contrast);font-size:38px;font-weight:800}.onboarding h1{margin-top:24px;font-size:26px}.onboarding>p{margin:8px 0 28px;color:var(--ae-text-muted)}input,textarea{width:100%;border:1px solid var(--ae-border);border-radius:9px;background:var(--ae-bg-elev);padding:12px;color:var(--ae-text)}.onboarding input{max-width:360px;margin:14px}.primary,.send{background:var(--ae-accent)!important;color:var(--ae-accent-contrast)!important}.wide{width:min(360px,100%);padding:13px;border-radius:9px;font-weight:700}.avatar-picker{display:flex;gap:8px;margin:10px}.avatar-picker button{width:46px;height:46px;border-radius:50%;background:var(--ae-bg-elev);font-size:22px}.avatar-picker .selected{outline:2px solid var(--ae-accent)}.link-button{margin:16px;color:var(--ae-accent);cursor:pointer}.link-button input,.attach input{display:none}.add-menu{position:absolute;z-index:20;right:18px;top:54px;display:flex;flex-direction:column;width:160px;padding:6px;background:var(--ae-bg-elev-2);border:1px solid var(--ae-border);box-shadow:var(--ae-shadow)}.add-menu button{padding:12px;text-align:left}.search,.chat-search{display:flex;align-items:center;margin:10px 14px;padding:0 10px;border-radius:8px;background:var(--ae-bg-elev)}.search input,.chat-search input{border:0;background:transparent}.conversation{position:relative;display:flex;align-items:center;gap:12px;padding:12px 16px;border-bottom:1px solid var(--ae-border);cursor:pointer}.avatar,.mini-avatar{display:grid;place-items:center;flex:none;width:48px;height:48px;border-radius:10px;background:var(--ae-accent-soft);color:var(--ae-accent);font-weight:700}.conversation-body{min-width:0;flex:1}.conversation-body>div{display:flex;justify-content:space-between;gap:10px}.conversation-body time,.conversation-body p{font-size:12px;color:var(--ae-text-muted)}.conversation-body p{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.draft{color:var(--ae-danger)}.badge{min-width:20px;height:20px;padding:0 6px;border-radius:10px;background:var(--ae-danger);color:white;font-size:11px;text-align:center}.pin{position:absolute;right:5px;bottom:4px;color:var(--ae-text-subtle)}.empty{text-align:center;padding:80px 20px;color:var(--ae-text-muted)}.empty>div{font-size:44px}.empty h2{color:var(--ae-text);font-size:18px}.empty.small{padding:32px}.chat-panel{height:100vh;height:100dvh;display:flex;flex-direction:column;background:var(--ae-bg)}.chat-head{flex:none;height:58px;display:flex;align-items:center;gap:10px;padding:0 12px;border-bottom:1px solid var(--ae-border)}.chat-head>button{font-size:34px}.chat-head>div{flex:1;text-align:center}.chat-head h2{font-size:16px}.chat-head span{font-size:11px;color:var(--ae-text-muted)}details{position:relative}summary{cursor:pointer;list-style:none}.chat-menu,.contact-menu{position:absolute;z-index:10;right:0;top:28px;width:180px;padding:8px;background:var(--ae-bg-elev-2);border:1px solid var(--ae-border);box-shadow:var(--ae-shadow)}.chat-menu button,.contact-menu button{display:block;width:100%;padding:10px;text-align:left}.messages{flex:1;overflow:auto;padding:14px 12px;overscroll-behavior:contain}.message-row{display:flex;gap:8px;margin:12px 0}.message-row.mine{flex-direction:row-reverse}.mini-avatar{width:34px;height:34px;border-radius:7px}.message-stack{max-width:78%}.mine .message-stack{display:flex;flex-direction:column;align-items:flex-end}.bubble{padding:9px 12px;border-radius:5px 12px 12px 12px;background:var(--ae-bg-elev-2);white-space:pre-wrap;overflow-wrap:anywhere}.mine .bubble{border-radius:12px 5px 12px 12px;background:var(--ae-accent);color:var(--ae-accent-contrast)}.bubble button{padding:3px}.message-state,.message-stack>small{color:var(--ae-text-subtle);font-size:10px}.message-actions summary{font-size:10px;color:var(--ae-text-subtle)}.message-actions>div{display:flex;gap:4px}.message-actions button{font-size:11px;color:var(--ae-accent)}.reply{padding:8px 14px;background:var(--ae-bg-elev);font-size:12px}.composer{flex:none;display:flex;align-items:flex-end;gap:7px;padding:8px 10px calc(8px + env(safe-area-inset-bottom));border-top:1px solid var(--ae-border);background:var(--ae-bg-elev)}.composer textarea{min-height:40px;max-height:96px;resize:none;background:var(--ae-bg)}.composer button,.attach{min-width:40px;height:40px;display:grid;place-items:center;border-radius:8px}.composer .send{padding:0 12px}.recording{color:var(--ae-danger)}.quick-actions{margin:12px 0;background:var(--ae-bg-elev)}.quick-actions button{width:100%;display:flex;align-items:center;gap:14px;padding:14px 18px;border-bottom:1px solid var(--ae-border);text-align:left}.quick-actions button>span{font-size:24px;color:var(--ae-accent)}.quick-actions small,.contact small{display:block;color:var(--ae-text-muted)}.pair-step{margin:14px;padding:16px;background:var(--ae-bg-elev)}.pair-step textarea{margin:10px 0}.pair-step button{padding:10px;color:var(--ae-accent)}.section-title{padding:18px 16px 8px;font-size:14px;color:var(--ae-text-muted)}.contact{position:relative;display:flex;align-items:center;gap:12px;padding:12px 16px;border-bottom:1px solid var(--ae-border)}.contact>div:nth-child(2){flex:1}.contact>button{color:var(--ae-accent)}.verify{position:absolute!important;z-index:5;left:12px;right:12px;top:70px;padding:14px;background:var(--ae-bg-elev-2);border:1px solid var(--ae-border)}.sas{display:block;font:700 22px var(--ae-font-mono);letter-spacing:3px;color:var(--ae-accent)}.profile{display:flex;align-items:center;gap:16px;padding:24px 18px;background:var(--ae-bg-elev)}.avatar.large{width:64px;height:64px;font-size:28px}.profile p,.settings-group p{color:var(--ae-text-muted);font-size:12px}.settings-group{margin-top:12px;background:var(--ae-bg-elev)}.settings-group>details{padding:16px 18px;border-bottom:1px solid var(--ae-border)}.settings-group>details>summary{font-weight:600}.settings-group button{padding:9px;color:var(--ae-accent)}.button-row{display:flex;justify-content:center;gap:8px}.fingerprint{word-break:break-all;font-family:var(--ae-font-mono)}.qr{display:block;width:min(300px,100%);margin:14px auto}.small-qr{width:180px}.scanner{position:fixed;inset:0;z-index:100;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#05080c;color:white}.camera{width:min(90vw,520px);max-height:70vh}.scan-frame{position:absolute;width:250px;height:250px;border:2px solid var(--ae-accent)}.scanner button{margin-top:16px;padding:10px 24px;background:white;color:#111}.call-banner{position:fixed;z-index:50;top:12px;left:12px;right:12px;padding:12px;background:var(--ae-bg-elev-2);box-shadow:var(--ae-shadow)}.call-banner button{margin-left:10px;color:var(--ae-accent)}.bottom-nav{position:fixed;z-index:30;left:50%;bottom:0;transform:translateX(-50%);width:min(720px,100%);height:62px;padding-bottom:env(safe-area-inset-bottom);display:flex;border-top:1px solid var(--ae-border);background:color-mix(in srgb,var(--ae-bg) 94%,transparent);backdrop-filter:blur(12px)}.bottom-nav button{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;font-size:11px;color:var(--ae-text-muted)}.bottom-nav button span{font-size:19px}.bottom-nav .active{color:var(--ae-accent)}.danger-text{color:var(--ae-danger)!important}@media(min-width:721px){.aether{border-left:1px solid var(--ae-border);border-right:1px solid var(--ae-border)}}
</style>
