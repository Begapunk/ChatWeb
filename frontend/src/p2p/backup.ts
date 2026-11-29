import type { VaultRecord } from "./crypto";

export interface EncryptedBackup {
  format: "aether-backup-v2";
  kdf: { name: "PBKDF2-SHA-256"; iterations: number; salt: string };
  cipher: { name: "AES-GCM"; iv: string; ciphertext: string };
}

const ITERATIONS = 250_000;
const encoder = new TextEncoder();

function encode(bytes: Uint8Array): string {
  let value = "";
  for (const byte of bytes) value += String.fromCharCode(byte);
  return btoa(value);
}

function decode(value: string, maxLength = 256): Uint8Array {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length > maxLength) throw new Error("备份编码无效");
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

async function key(password: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  if (password.length < 12) throw new Error("备份口令至少需要 12 个字符");
  const material = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations }, material,
    { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

export async function createEncryptedBackup(vault: VaultRecord, localSecret: string, password: string, data?: unknown): Promise<EncryptedBackup> {
  if (!/^[0-9a-f]{64}$/.test(localSecret)) throw new Error("本地设备解锁材料无效");
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = encoder.encode(JSON.stringify({ vault, localSecret, data }));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await key(password, salt, ITERATIONS), plaintext));
  return { format: "aether-backup-v2", kdf: { name: "PBKDF2-SHA-256", iterations: ITERATIONS, salt: encode(salt) },
    cipher: { name: "AES-GCM", iv: encode(iv), ciphertext: encode(ciphertext) } };
}

export async function openEncryptedBackup(input: unknown, password: string): Promise<{ vault: VaultRecord; localSecret: string; data?: unknown }> {
  const backup = input as EncryptedBackup;
  if (backup?.format !== "aether-backup-v2" || backup.kdf?.name !== "PBKDF2-SHA-256" || backup.cipher?.name !== "AES-GCM" ||
      backup.kdf.iterations !== ITERATIONS) throw new Error("不是受支持的 Aether 2.0 备份");
  const salt = decode(backup.kdf.salt); const iv = decode(backup.cipher.iv);
  const encrypted = decode(backup.cipher.ciphertext, 200 * 1024 * 1024);
  if (salt.length !== 16 || iv.length !== 12 || encrypted.length < 32) throw new Error("备份结构无效");
  try {
    const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: iv as BufferSource }, await key(password, salt, backup.kdf.iterations), encrypted as BufferSource);
    const result = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext)) as { vault: VaultRecord; localSecret: string; data?: unknown };
    if (!result.vault || !/^[0-9a-f]{64}$/.test(result.localSecret)) throw new Error();
    return result;
  } catch { throw new Error("备份口令错误或文件已损坏"); }
}
