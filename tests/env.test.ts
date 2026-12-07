import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clearEnvCache, parseShellEnvironment, persistUserEnv, resolveEnv, userEnvValue } from "../src/core/env";

const tempHomes: string[] = [];

afterEach(() => {
  clearEnvCache();
  for (const home of tempHomes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function makeHome(): string {
  const home = mkdtempSync(join(process.cwd(), ".nimsync-env-test-"));
  tempHomes.push(home);
  return home;
}

describe("environment lookup", () => {
  test("parses declared shell variables, including empty values", () => {
    const parsed = parseShellEnvironment('export TOKEN="value with spaces"\nexport EMPTY=""\nexport COMMENT=value # ignored\n');

    expect(parsed.get("TOKEN")).toBe("value with spaces");
    expect(parsed.get("EMPTY")).toBe("");
    expect(parsed.get("COMMENT")).toBe("value");
  });

  test("uses process values and the Linux shell configuration fallback", () => {
    const home = makeHome();
    writeFileSync(join(home, ".zshrc"), 'export LINUX_KEY="shell-value"\nexport OVERRIDE_KEY="shell-value"\n');

    expect(resolveEnv("LINUX_KEY", { platform: "linux", home, environment: {} })).toBe("shell-value");
    expect(resolveEnv("OVERRIDE_KEY", { platform: "linux", home, environment: { OVERRIDE_KEY: " process-value " } })).toBe("process-value");
    expect(userEnvValue("OVERRIDE_KEY", { platform: "linux", home, environment: { OVERRIDE_KEY: "" } })).toBe("shell-value");
  });

  test("uses Windows process variables and never parses a Zsh file", () => {
    const home = makeHome();
    writeFileSync(join(home, ".zshrc"), 'export WINDOWS_KEY="must-not-be-read"\n');

    expect(resolveEnv("WINDOWS_KEY", { platform: "win32", home, environment: {} })).toBeUndefined();
    expect(resolveEnv("WINDOWS_KEY", { platform: "win32", home, environment: { WINDOWS_KEY: "windows-value" } })).toBe("windows-value");
  });

  if (process.platform !== "win32") test("persists Linux user variables with private file permissions", () => {
    const home = makeHome();
    const name = "NIMSYNC_ENV_TEST_SECRET";
    const previous = process.env[name];

    try {
      persistUserEnv({ [name]: 'value with $dollar and "quotes"' }, { platform: "linux", home });
      clearEnvCache();

      expect(resolveEnv(name, { platform: "linux", home, environment: {} })).toBe('value with $dollar and "quotes"');
      expect(readFileSync(join(home, ".zshrc"), "utf8")).toContain('export NIMSYNC_ENV_TEST_SECRET="value with \\$dollar and \\\"quotes\\\""');
      expect(statSync(join(home, ".zshrc")).mode & 0o777).toBe(0o600);
    } finally {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    }
  });
});