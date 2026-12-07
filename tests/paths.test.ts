import { describe, expect, test } from "bun:test";
import {
  defaultConfigPath,
  managedFilePath,
  profilesFilePath,
  slugMapFilePath,
} from "../src/core/paths";

describe("platform paths", () => {
  test("uses the Linux home defaults and XDG directories", () => {
    const options = { home: "/home/alice", platform: "linux" as const, env: {} };

    expect(defaultConfigPath(options)).toBe("/home/alice/.config/opencode/opencode.jsonc");
    expect(managedFilePath(options)).toBe("/home/alice/.local/state/nimsync/managed.json");
    expect(profilesFilePath(options)).toBe("/home/alice/.local/state/nimsync/profiles.json");
    expect(slugMapFilePath(options)).toBe("/home/alice/.cache/nimsync/slugmap.json");
  });

  test("uses Windows separators under the user profile", () => {
    const options = { home: "C:\\Users\\Alice", platform: "win32" as const, env: {} };

    expect(defaultConfigPath(options)).toBe("C:\\Users\\Alice\\.config\\opencode\\opencode.jsonc");
    expect(managedFilePath(options)).toBe("C:\\Users\\Alice\\.local\\state\\nimsync\\managed.json");
    expect(profilesFilePath(options)).toBe("C:\\Users\\Alice\\.local\\state\\nimsync\\profiles.json");
    expect(slugMapFilePath(options)).toBe("C:\\Users\\Alice\\.cache\\nimsync\\slugmap.json");
  });

  test("honors XDG overrides on both platforms", () => {
    const linux = {
      home: "/home/alice",
      platform: "linux" as const,
      env: {
        XDG_CONFIG_HOME: "/mnt/config",
        XDG_STATE_HOME: "/mnt/state",
        XDG_CACHE_HOME: "/mnt/cache",
      },
    };
    const windows = {
      home: "C:\\Users\\Alice",
      platform: "win32" as const,
      env: {
        XDG_CONFIG_HOME: "D:\\portable\\config",
        XDG_STATE_HOME: "D:\\portable\\state",
        XDG_CACHE_HOME: "D:\\portable\\cache",
      },
    };

    expect(defaultConfigPath(linux)).toBe("/mnt/config/opencode/opencode.jsonc");
    expect(managedFilePath(linux)).toBe("/mnt/state/nimsync/managed.json");
    expect(slugMapFilePath(linux)).toBe("/mnt/cache/nimsync/slugmap.json");
    expect(defaultConfigPath(windows)).toBe("D:\\portable\\config\\opencode\\opencode.jsonc");
    expect(managedFilePath(windows)).toBe("D:\\portable\\state\\nimsync\\managed.json");
    expect(slugMapFilePath(windows)).toBe("D:\\portable\\cache\\nimsync\\slugmap.json");
  });
});