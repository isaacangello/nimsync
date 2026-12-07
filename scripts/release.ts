#!/usr/bin/env bun
// nimsync release — semantic versioning (https://semver.org/)
// Usage: bun run release patch|minor|major
//
// 1. Bump the package version.
// 2. Add an entry to CHANGELOG.md.
// 3. Commit and tag the release.
// 4. Build standalone Linux and Windows binaries and checksums.
// 5. Create a GitHub Release when a remote is configured.
//
// Content flags:
//   --changelog "a; b"       Added bullets
//   --changelog-fixed "x; y" Fixed bullets

import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

function run(command: string, args: string[]): void {
  console.log(`$ ${[command, ...args].join(" ")}`);
  const result = spawnSync(command, args, { cwd: ROOT, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited with status ${result.status ?? "unknown"}.`);
}

function capture(command: string, args: string[]): string {
  const result = spawnSync(command, args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (result.error) throw result.error;
  if (result.status !== 0) return "";
  return result.stdout.trim();
}

const kind = (process.argv[2] ?? "patch") as "patch" | "minor" | "major";
if (!["patch", "minor", "major"].includes(kind)) {
  console.error('Usage: bun run release patch|minor|major [--changelog "change 1; change 2"]');
  process.exit(2);
}

// Parse semicolon-separated release note bullets.
function bulletsOf(flag: string): string[] {
  const idx = process.argv.indexOf(flag);
  if (idx < 0 || !process.argv[idx + 1]) return [];
  return process.argv[idx + 1]
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
}

const bullets = bulletsOf("--changelog");
const bulletsFixed = bulletsOf("--changelog-fixed");

function section(title: string, items: string[]): string {
  if (items.length === 0) return "";
  return `### ${title}\n\n${items.map((b) => `- ${b}`).join("\n")}`;
}

function entryFor(
  next: string,
  today: string,
  added: string[],
  fixed: string[]
): string {
  const body = [
    section("Added", added),
    section("Fixed", fixed),
  ]
    .filter(Boolean)
    .join("\n\n");
  return `## [${next}] - ${today}\n\n${body || "- (Describe the changes in this release.)"}\n`;
}

function bump(version: string, k: "patch" | "minor" | "major"): string {
  const [x, y, z] = version.split(".").map(Number);
  if (k === "major") return `${x + 1}.0.0`;
  if (k === "minor") return `${x}.${y + 1}.0`;
  return `${x}.${y}.${z + 1}`;
}

const pkgPath = join(ROOT, "package.json");
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
const next = bump(pkg.version, kind);

pkg.version = next;
writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

const today = new Date().toISOString().slice(0, 10);

/** Insert a release below Unreleased, or before the first release heading. */
function insertEntry(header: string, entry: string): string {
  const lines = header.split("\n");
  const isVersionHeading = (l: string): boolean => /^##\s*\[/.test(l);
  const unreleasedIdx = lines.findIndex((l) => /^##\s*\[unreleased\]/i.test(l));
  let insertAt: number;
  if (unreleasedIdx >= 0) {
    const nextSection = lines.findIndex((l, i) => i > unreleasedIdx && isVersionHeading(l));
    insertAt = nextSection >= 0 ? nextSection : lines.length;
  } else {
    const firstSection = lines.findIndex(isVersionHeading);
    insertAt = firstSection >= 0 ? firstSection : lines.length;
  }
  const before = lines.slice(0, insertAt).join("\n").replace(/\n+$/, "");
  const after = lines.slice(insertAt).join("\n").replace(/^\n+/, "");
  return `${before}\n\n${entry}\n${after}`;
}

// Update the English changelog.
const changelogPath = join(ROOT, "CHANGELOG.md");
let header = `# Changelog\n\nFormat based on https://keepachangelog.com/en/1.1.0/ and Semantic Versioning.\n`;
if (existsSync(changelogPath)) header = readFileSync(changelogPath, "utf8");
writeFileSync(
  changelogPath,
  insertEntry(header, entryFor(next, today, bullets, bulletsFixed))
);

run("git", ["add", "package.json", "CHANGELOG.md"]);
run("git", ["commit", "-m", `chore(release): v${next}`]);
run("git", ["tag", `v${next}`]);

// Versioned asset names avoid stale CDN cache when a release is recreated.
const distPath = join(ROOT, "dist");
mkdirSync(distPath, { recursive: true });
for (const name of readdirSync(distPath)) {
  const isReleaseAsset = /^nimsync-\d+\.\d+\.\d+-(?:linux-(?:x64|arm64)|windows-x64\.exe)$/.test(name);
  if (!isReleaseAsset && name !== "SHA256SUMS" && name !== "NOTES.md") continue;
  const artifactPath = join(distPath, name);
  if (lstatSync(artifactPath).isDirectory()) throw new Error(`Refusing to remove a directory from dist: ${artifactPath}`);
  unlinkSync(artifactPath);
}

const targets = [
  { bunTarget: "bun-linux-x64", asset: `nimsync-${next}-linux-x64` },
  { bunTarget: "bun-linux-arm64", asset: `nimsync-${next}-linux-arm64` },
  { bunTarget: "bun-windows-x64", asset: `nimsync-${next}-windows-x64.exe` },
];
const assets = targets.map(({ bunTarget, asset }) => {
  const output = join(distPath, asset);
  run("bun", ["build", "--compile", `--target=${bunTarget}`, "--outfile", output, "src/index.ts"]);
  return output;
});

const checksums = assets.map((asset) => {
  const hash = createHash("sha256").update(readFileSync(asset)).digest("hex");
  return `${hash}  ${basename(asset)}`;
});
const checksumsPath = join(distPath, "SHA256SUMS");
writeFileSync(checksumsPath, `${checksums.join("\n")}\n`);

// Create the GitHub Release when an origin remote is configured.
const remote = capture("git", ["remote", "get-url", "origin"]);
if (remote) {
  run("git", ["push", "origin", "main", "--tags"]);
  const repo = "https://github.com/isaacangello/nimsync";
  const enBlock = [
    bullets.length ? `### Added\n\n${bullets.map((b) => `- ${b}`).join("\n")}` : "",
    bulletsFixed.length ? `### Fixed\n\n${bulletsFixed.map((b) => `- ${b}`).join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  const notes = [
    enBlock ? `## English\n\n${enBlock}` : "",
    `See [CHANGELOG](${repo}/blob/v${next}/CHANGELOG.md).`,
  ]
    .filter(Boolean)
    .join("\n\n");
  const notesPath = join(distPath, "NOTES.md");
  writeFileSync(notesPath, `${notes}\n`);
  run("gh", [
    "release",
    "create",
    `v${next}`,
    ...assets,
    checksumsPath,
    "--title",
    `v${next}`,
    "--notes-file",
    notesPath,
    "--verify-tag",
  ]);
  console.log(`\n✓ Published release v${next}`);
} else {
  console.log(`\n⚠ No origin remote — local release created (tag v${next}); binaries are in dist/.`);
}
console.log(`\n✓ v${next} — next AUR step: update pkgver and sha256sums in the PKGBUILD.`);
