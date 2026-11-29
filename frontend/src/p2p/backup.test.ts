import { expect, it } from "vitest";
import { createVault } from "./crypto";
import { createEncryptedBackup, openEncryptedBackup } from "./backup";

it("encrypts the auto-unlock material in a password protected portable backup", async () => {
  const device = await createVault("Alice", "local-secret-passphrase");
  const localSecret = "a".repeat(64);
  const data = {
    rooms: [{ name: "private-room-name" }],
    messages: [{ ciphertext: "encrypted-message-sentinel" }],
    attachment: "x".repeat(2_100_000),
  };
  const backup = await createEncryptedBackup(device.record, localSecret, "portable-backup-passphrase", data);
  const serialized = JSON.stringify(backup);
  expect(serialized).not.toContain(localSecret);
  expect(serialized).not.toContain("private-room-name");
  expect(serialized).not.toContain("encrypted-message-sentinel");
  expect(serialized).not.toContain("x".repeat(128));
  const restored = await openEncryptedBackup(backup, "portable-backup-passphrase");
  expect(restored.localSecret).toBe(localSecret);
  expect(restored.vault.publicIdentity.deviceId).toBe(device.record.publicIdentity.deviceId);
  expect(restored.data).toEqual(data);
  await expect(openEncryptedBackup(backup, "incorrect-backup-passphrase")).rejects.toThrow("口令错误");

  const tampered = structuredClone(backup);
  const first = tampered.cipher.ciphertext[0];
  tampered.cipher.ciphertext = `${first === "A" ? "B" : "A"}${tampered.cipher.ciphertext.slice(1)}`;
  await expect(openEncryptedBackup(tampered, "portable-backup-passphrase")).rejects.toThrow("文件已损坏");
});
