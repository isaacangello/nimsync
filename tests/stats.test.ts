import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";

describe("nimsync-stats command", () => {
  test("shows help without shell utilities or network access", () => {
    const result = spawnSync(process.execPath, ["scripts/nimsync-stats.ts", "--help"], {
      cwd: process.cwd(),
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("nimsync-stats");
    expect(result.stdout).toContain("No Bash, jq, curl, or GitHub CLI installation is required.");
  });

  test("rejects unknown options", () => {
    const result = spawnSync(process.execPath, ["scripts/nimsync-stats.ts", "--unknown"], {
      cwd: process.cwd(),
      encoding: "utf8",
    });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Unknown option.");
  });
});