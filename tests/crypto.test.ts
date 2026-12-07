import { describe, expect, test } from "bun:test";
import { decryptSecretPayload, encryptSecretPayload } from "../src/core/crypto";

describe("encrypted credential payloads", () => {
  test("round-trips credentials with the right password", async () => {
    const secrets = { NVIDIA_API_KEY: "nvapi-secret", CUSTOM_KEY: "value with spaces" };
    const encrypted = await encryptSecretPayload(secrets, "correct horse battery staple", "test manifest");

    expect(encrypted.algorithm).toBe("scrypt-aes-256-gcm");
    expect(JSON.stringify(encrypted)).not.toContain("nvapi-secret");
    expect(await decryptSecretPayload(encrypted, "correct horse battery staple", "test manifest")).toEqual(secrets);
  });

  test("rejects a wrong password and an altered payload", async () => {
    const encrypted = await encryptSecretPayload({ NVIDIA_API_KEY: "nvapi-secret" }, "correct horse battery staple", "test manifest");

    await expect(decryptSecretPayload(encrypted, "wrong password", "test manifest")).rejects.toThrow(
      "password is incorrect or the payload is corrupted"
    );
    const tampered = { ...encrypted, authTag: `${encrypted.authTag[0] === "A" ? "B" : "A"}${encrypted.authTag.slice(1)}` };
    await expect(decryptSecretPayload(tampered, "correct horse battery staple", "test manifest")).rejects.toThrow(
      "password is incorrect or the payload is corrupted"
    );
    await expect(decryptSecretPayload(encrypted, "correct horse battery staple", "changed manifest")).rejects.toThrow(
      "password is incorrect or the payload is corrupted"
    );
  });
});