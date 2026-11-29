import { expect, it } from "vitest";
import { createVault } from "./crypto";
import { createEncryptedBackup, openEncryptedBackup } from "./backup";

it("encrypts the auto-unlock material in a password protected portable backup", async () => {
  const device = await createVault("Alice", "local-secret-passphrase");
  const localSecret = "a".repeat(64);
  const backup = await createEncryptedBackup(device.record, localSecret, "portable-backup-passphrase");
  expect(JSON.stringify(backup)).not.toContain(localSecret);
  const restored = await openEncryptedBackup(backup, "portable-backup-passphrase");
  expect(restored.localSecret).toBe(localSecret);
  expect(restored.vault.publicIdentity.deviceId).toBe(device.record.publicIdentity.deviceId);
  await expect(openEncryptedBackup(backup, "incorrect-backup-passphrase")).rejects.toThrow("口令错误");
});
