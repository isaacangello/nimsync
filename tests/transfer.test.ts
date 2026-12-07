import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decryptSecretPayload, encryptSecretPayload } from "../src/core/crypto";
import {
  createTransferArchive,
  mergeProviderBlocks,
  mergeStateRecords,
  parseTransferArchive,
  transferManifest,
  TRANSFER_FORMAT,
  writeTransferTransaction,
} from "../src/core/transfer";
import type { TransferSource } from "../src/core/transfer";
import { parse } from "jsonc-parser";

const source: TransferSource = {
  configData: {
    providers: {
      "nvidia-nim": {
        settings: { apiKey: "{env:NVIDIA_API_KEY}" },
        models: { "model.one": { settings: { apiKey: "nvapi-literal-secret" } } },
      },
      gateway: { settings: { apiKey: "custom-literal-secret" } },
      "unmanaged-provider": { settings: { apiKey: "must-not-be-exported" } },
    },
  },
  managed: {
    "model.one": { name: "Model One", addedAt: "2026-01-01T00:00:00.000Z", version: "0.7.1", via: "add" },
  },
  customProfiles: {
    gateway: {
      providerId: "gateway",
      label: "Gateway",
      baseURL: "https://gateway.example/v1",
      envKeys: ["GATEWAY_API_KEY"],
      initApiKeyEnv: "GATEWAY_INIT_KEY",
      keyExample: "sk-example...",
      marker: " ·GW",
      tier: "paid",
      createdAt: "2026-01-01T00:00:00.000Z",
      version: "0.7.1",
    },
  },
};

describe("portable transfer archives", () => {
  test("redacts literals and preserves references in a safe archive", () => {
    const { archive, secretValues } = createTransferArchive(source, { createdAt: "2026-01-01T00:00:00.000Z" });
    const serialized = JSON.stringify(archive);

    expect(archive.format).toBe(TRANSFER_FORMAT);
    expect(archive.schemaVersion).toBe(1);
    expect(Object.keys(archive.providers).sort()).toEqual(["gateway", "nvidia-nim"]);
    expect(archive.providers["nvidia-nim"].settings).toEqual({ apiKey: "{env:NVIDIA_API_KEY}" });
    expect(archive.redactedCredentials).toHaveLength(2);
    expect(archive.requiredEnvironmentVariables).toContain("NVIDIA_API_KEY");
    expect(archive.requiredEnvironmentVariables).toContain("GATEWAY_API_KEY");
    expect(archive.requiredEnvironmentVariables).toContain("GATEWAY_INIT_KEY");
    expect(archive.missingEnvironmentVariables).toEqual(archive.requiredEnvironmentVariables);
    expect(archive.customProfiles.gateway.providerId).toBe("gateway");
    expect(archive.managed).toEqual(source.managed);
    expect(serialized).not.toContain("nvapi-literal-secret");
    expect(serialized).not.toContain("custom-literal-secret");
    expect(serialized).not.toContain("must-not-be-exported");
    expect(secretValues).toEqual({});
    expect(parseTransferArchive(serialized)).toEqual(archive);
  });

  test("collects referenced and literal values only for the encrypted payload", () => {
    const { archive, secretValues } = createTransferArchive(source, {
      includeSecrets: true,
      resolveEnvironment: (name) => (name === "NVIDIA_API_KEY" ? "nvapi-from-environment" : name === "GATEWAY_API_KEY" ? "gateway-from-environment" : undefined),
    });

    expect(secretValues.NVIDIA_API_KEY).toBe("nvapi-from-environment");
    expect(secretValues.GATEWAY_API_KEY).toBe("gateway-from-environment");
    expect(Object.values(secretValues)).toContain("nvapi-literal-secret");
    expect(Object.values(secretValues)).toContain("custom-literal-secret");
    expect(archive.redactedCredentials.every((item) => item.includedInEncryptedPayload)).toBe(true);
    expect(JSON.stringify(archive)).not.toContain("nvapi-from-environment");
    expect(JSON.stringify(archive)).not.toContain("nvapi-literal-secret");
  });

  test("accepts an archive after attaching authenticated encrypted credentials", async () => {
    const { archive, secretValues } = createTransferArchive(source, {
      includeSecrets: true,
      resolveEnvironment: (name) => (name === "NVIDIA_API_KEY" ? "nvapi-from-environment" : undefined),
    });
    archive.encryptedCredentials = await encryptSecretPayload(
      secretValues,
      "correct horse battery staple",
      transferManifest(archive)
    );

    expect(parseTransferArchive(JSON.stringify(archive)).encryptedCredentials).toEqual(archive.encryptedCredentials);
    expect(JSON.stringify(archive)).not.toContain("custom-literal-secret");

    const altered = structuredClone(archive);
    altered.providers["nvidia-nim"].package = "changed-provider-package";
    await expect(
      decryptSecretPayload(altered.encryptedCredentials!, "correct horse battery staple", transferManifest(altered))
    ).rejects.toThrow("password is incorrect or the payload is corrupted");
  });

  test("rejects unknown schemas and literal credential values in provider blocks", () => {
    const { archive } = createTransferArchive(source);
    expect(() => parseTransferArchive(JSON.stringify({ ...archive, schemaVersion: 999 }))).toThrow("Unsupported");
    const unsafe = structuredClone(archive);
    unsafe.providers["nvidia-nim"].settings = { apiKey: "plaintext-secret" };
    expect(() => parseTransferArchive(JSON.stringify(unsafe))).toThrow("unsafe provider block");
  });

  test("merges provider blocks surgically and preserves unrelated JSONC", () => {
    const config = `{
  // Keep the user's default model and comments.
  "model": "manual/model",
  "theme": "dark",
  "providers": {
    "manual-provider": { "settings": { "apiKey": "manual-literal-value" } },
    "nvidia-nim": { "settings": { "apiKey": "{env:OLD_KEY}" } }
  }
}\n`;
    const imported = {
      "nvidia-nim": { settings: { apiKey: "{env:NVIDIA_API_KEY}" } },
      google: { settings: { apiKey: "{env:GOOGLE_API_KEY}" } },
    };
    const merged = mergeProviderBlocks(config, imported);
    const parsed = parse(merged.text) as Record<string, unknown>;

    expect(merged.added).toEqual(["google"]);
    expect(merged.replaced).toEqual(["nvidia-nim"]);
    expect(merged.text).toContain("Keep the user's default model and comments.");
    expect(parsed.model).toBe("manual/model");
    expect(parsed.theme).toBe("dark");
    expect((parsed.providers as Record<string, unknown>)["manual-provider"]).toEqual({
      settings: { apiKey: "manual-literal-value" },
    });
    expect((parsed.providers as Record<string, unknown>)["nvidia-nim"]).toEqual(imported["nvidia-nim"]);
  });

  test("merges state records while preserving profiles not present in the archive", () => {
    const merged = mergeStateRecords(
      { "model.one": { name: "old" }, "custom:other:model": { name: "keep" } },
      { "model.one": { name: "new" }, "google:model": { name: "added" } }
    );

    expect(merged.added).toEqual(["google:model"]);
    expect(merged.replaced).toEqual(["model.one"]);
    expect(merged.value).toEqual({
      "model.one": { name: "new" },
      "custom:other:model": { name: "keep" },
      "google:model": { name: "added" },
    });
  });

  test("backs up changed files and rolls every file back after a failed transaction", () => {
    const directory = mkdtempSync(join(process.cwd(), ".nimsync-transfer-test-"));
    const configPath = join(directory, "opencode.jsonc");
    const managedPath = join(directory, "managed.json");
    const newProfilesPath = join(directory, "profiles.json");
    writeFileSync(configPath, "{\"model\":\"before\"}\n");
    writeFileSync(managedPath, "{\"old\":true}\n");

    try {
      let backupsBeforeFailure: string[] = [];
      expect(() =>
        writeTransferTransaction(
          [
            { path: configPath, content: "{\"model\":\"after\"}\n" },
            { path: managedPath, content: "{\"new\":true}\n" },
            { path: newProfilesPath, content: "{}\n" },
          ],
          () => {
            backupsBeforeFailure = readdirSync(directory).filter((name) => name.includes(".bak-nimsync-"));
            throw new Error("post-write validation failed");
          }
        )
      ).toThrow("post-write validation failed");

      expect(readFileSync(configPath, "utf8")).toBe("{\"model\":\"before\"}\n");
      expect(readFileSync(managedPath, "utf8")).toBe("{\"old\":true}\n");
      expect(existsSync(newProfilesPath)).toBe(false);
      expect(backupsBeforeFailure).toHaveLength(2);
      expect(backupsBeforeFailure.every((name) => existsSync(join(directory, name)))).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});