import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "jsonc-parser";
import { runImport } from "../src/cli/import";
import { createTransferArchive } from "../src/core/transfer";
import type { TransferSource } from "../src/core/transfer";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("nimsync import", () => {
  test("previews, merges, and backs up providers and nimsync state", async () => {
    const directory = mkdtempSync(join(process.cwd(), ".nimsync-import-test-"));
    temporaryDirectories.push(directory);
    const previousStateHome = process.env.XDG_STATE_HOME;
    const previousNvidiaKey = process.env.NVIDIA_API_KEY;
    const previousGatewayKey = process.env.GATEWAY_API_KEY;
    const previousGatewayInitKey = process.env.GATEWAY_INIT_KEY;
    const stateHome = join(directory, "state");
    const stateDirectory = join(stateHome, "nimsync");
    const configDirectory = join(directory, "opencode");
    const configPath = join(configDirectory, "opencode.jsonc");
    const archivePath = join(directory, "portable-config.json");
    const managedPath = join(stateDirectory, "managed.json");
    const profilesPath = join(stateDirectory, "profiles.json");

    try {
      process.env.XDG_STATE_HOME = stateHome;
      process.env.NVIDIA_API_KEY = "local-test-value";
      process.env.GATEWAY_API_KEY = "local-test-value";
      process.env.GATEWAY_INIT_KEY = "local-test-value";
      mkdirSync(stateDirectory, { recursive: true });
      mkdirSync(configDirectory, { recursive: true });
      writeFileSync(
        configPath,
        `{
  // Keep the destination's unrelated OpenCode settings.
  "model": "manual/model",
  "providers": {
    "manual-provider": { "settings": { "apiKey": "manual-only-value" } },
    "nvidia-nim": { "settings": { "apiKey": "{env:OLD_NVIDIA_KEY}" } }
  }
}\n`
      );
      writeFileSync(managedPath, JSON.stringify({ "other:model": { name: "Keep me" } }));
      writeFileSync(profilesPath, JSON.stringify({ legacy: { providerId: "legacy" } }));

      const source: TransferSource = {
        configData: {
          providers: {
            "nvidia-nim": { settings: { apiKey: "{env:NVIDIA_API_KEY}" } },
            gateway: { settings: { apiKey: "{env:GATEWAY_API_KEY}" } },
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
      const { archive } = createTransferArchive(source);
      writeFileSync(archivePath, JSON.stringify(archive));

      expect(await runImport({ config: configPath, yes: true }, archivePath)).toBe(0);

      const importedConfig = parse(readFileSync(configPath, "utf8")) as {
        model: string;
        providers: Record<string, { settings?: { apiKey?: string } }>;
      };
      expect(importedConfig.model).toBe("manual/model");
      expect(importedConfig.providers["manual-provider"].settings?.apiKey).toBe("manual-only-value");
      expect(importedConfig.providers["nvidia-nim"].settings?.apiKey).toBe("{env:NVIDIA_API_KEY}");
      expect(importedConfig.providers.gateway.settings?.apiKey).toBe("{env:GATEWAY_API_KEY}");
      expect(JSON.parse(readFileSync(managedPath, "utf8"))).toEqual({
        "other:model": { name: "Keep me" },
        "model.one": source.managed["model.one"],
      });
      expect(JSON.parse(readFileSync(profilesPath, "utf8"))).toEqual({
        legacy: { providerId: "legacy" },
        gateway: source.customProfiles.gateway,
      });
      expect(readdirSync(configDirectory).some((name) => name.startsWith("opencode.jsonc.bak-nimsync-"))).toBe(true);
      expect(readdirSync(stateDirectory).filter((name) => name.includes(".bak-nimsync-")).length).toBe(2);
      expect(existsSync(archivePath)).toBe(true);
    } finally {
      if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = previousStateHome;
      if (previousNvidiaKey === undefined) delete process.env.NVIDIA_API_KEY;
      else process.env.NVIDIA_API_KEY = previousNvidiaKey;
      if (previousGatewayKey === undefined) delete process.env.GATEWAY_API_KEY;
      else process.env.GATEWAY_API_KEY = previousGatewayKey;
      if (previousGatewayInitKey === undefined) delete process.env.GATEWAY_INIT_KEY;
      else process.env.GATEWAY_INIT_KEY = previousGatewayInitKey;
    }
  });
});