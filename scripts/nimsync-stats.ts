#!/usr/bin/env bun

import { stdout } from "node:process";

const REPOSITORY = "isaacangello/nimsync";
const AUR_PACKAGE = "nimsync-bin";
const WATCH_INTERVAL_MS = 60_000;
const COLOR = stdout.isTTY && process.env.NO_COLOR === undefined;

const style = {
  bold: COLOR ? "\x1b[1m" : "",
  dim: COLOR ? "\x1b[2m" : "",
  green: COLOR ? "\x1b[32m" : "",
  cyan: COLOR ? "\x1b[36m" : "",
  yellow: COLOR ? "\x1b[33m" : "",
  reset: COLOR ? "\x1b[0m" : "",
};

interface GitHubAsset {
  name?: string;
  download_count?: number;
}

interface GitHubRelease {
  tag_name?: string;
  assets?: GitHubAsset[];
}

interface GitHubRepository {
  stargazers_count?: number;
  forks_count?: number;
}

interface AurPackage {
  NumVotes?: number;
  Popularity?: number;
  OutOfDate?: number | null;
}

interface AurResponse {
  results?: AurPackage[];
}

function usage(): void {
  console.log(`nimsync-stats — adoption metrics for nimsync

Usage
  nimsync-stats            fetch and display the report once
  nimsync-stats --watch    refresh every 60 seconds (Ctrl+C to stop)
  nimsync-stats --help     show this help

Sources
  GitHub Releases: asset downloads and totals
  GitHub repository: stars and forks
  AUR: votes, popularity, and out-of-date status

No Bash, jq, curl, or GitHub CLI installation is required.`);
}

async function fetchJson<T>(url: string, github = false): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (github) {
    headers.Accept = "application/vnd.github+json";
    headers["User-Agent"] = "nimsync-stats";
    if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.json()) as T;
}

async function showStats(): Promise<void> {
  if (stdout.isTTY && process.env.NIMSYNC_STATS_NO_CLEAR !== "1") console.clear();

  const releasesRequest = fetchJson<GitHubRelease[]>(`https://api.github.com/repos/${REPOSITORY}/releases?per_page=100`, true);
  const repositoryRequest = fetchJson<GitHubRepository>(`https://api.github.com/repos/${REPOSITORY}`, true);
  const aurRequest = fetchJson<AurResponse>(`https://aur.archlinux.org/rpc/v5/info?arg[]=${AUR_PACKAGE}`);
  const [releasesResult, repositoryResult, aurResult] = await Promise.allSettled([
    releasesRequest,
    repositoryRequest,
    aurRequest,
  ]);

  const warnings: string[] = [];
  const releases = releasesResult.status === "fulfilled" ? releasesResult.value : [];
  if (releasesResult.status === "rejected") warnings.push("Could not query GitHub releases (rate limit or network error).");
  const repository = repositoryResult.status === "fulfilled" ? repositoryResult.value : {};
  if (repositoryResult.status === "rejected") warnings.push("Could not query GitHub repository metrics.");
  const aurPackage = aurResult.status === "fulfilled" ? aurResult.value.results?.[0] ?? {} : {};
  if (aurResult.status === "rejected") warnings.push("Could not query the AUR.");

  const assets = releases.flatMap((release) =>
    (release.assets ?? [])
      .filter((asset) => Number(asset.download_count) > 0)
      .map((asset) => ({ tag: release.tag_name ?? "unknown", name: asset.name ?? "unknown", downloads: Number(asset.download_count) }))
  );
  const totalDownloads = assets.reduce((total, asset) => total + asset.downloads, 0);

  console.log(`${style.bold}═══════════════════════════════════════════════${style.reset}`);
  console.log(`${style.bold}  nimsync — adoption statistics${style.reset}`);
  console.log(`${style.dim}  ${new Date().toLocaleString("en-US")}${style.reset}`);
  console.log(`${style.bold}═══════════════════════════════════════════════${style.reset}`);
  console.log();
  console.log(`${style.cyan}${style.bold}📥 GitHub Releases${style.reset}`);
  console.log(`  Total downloads: ${style.green}${style.bold}${totalDownloads}${style.reset}`);
  if (assets.length > 0) {
    for (const asset of assets) console.log(`  ${style.dim}${asset.tag} / ${asset.name}: ${asset.downloads}${style.reset}`);
  } else {
    console.log(`  ${style.dim}(no downloaded release assets yet)${style.reset}`);
  }
  console.log();
  console.log(`${style.cyan}${style.bold}⭐ GitHub repository${style.reset}`);
  console.log(`  Stars: ${repository.stargazers_count ?? "?"}`);
  console.log(`  Forks: ${repository.forks_count ?? "?"}`);
  console.log();
  console.log(`${style.cyan}${style.bold}🗳 AUR (${AUR_PACKAGE})${style.reset}`);
  console.log(`  Votes: ${aurPackage.NumVotes ?? 0}`);
  console.log(`  Popularity: ${Number(aurPackage.Popularity ?? 0).toFixed(2)}`);
  if (aurPackage.OutOfDate != null) console.log(`  ${style.yellow}⚠ Marked out of date${style.reset}`);
  console.log();
  console.log(`${style.bold}───────────────────────────────────────────────${style.reset}`);
  console.log(`${style.dim}  Links:${style.reset}`);
  console.log(`  ${style.dim}AUR:      https://aur.archlinux.org/packages/${AUR_PACKAGE}${style.reset}`);
  console.log(`  ${style.dim}Releases: https://github.com/${REPOSITORY}/releases${style.reset}`);
  console.log(`  ${style.dim}Traffic:  https://github.com/${REPOSITORY}/pulse${style.reset}`);
  for (const warning of warnings) console.warn(`${style.yellow}Warning: ${warning}${style.reset}`);
  console.log(`${style.bold}═══════════════════════════════════════════════${style.reset}`);
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    usage();
    return 0;
  }
  if (args.length > 1 || (args.length === 1 && args[0] !== "--watch")) {
    console.error("Unknown option. Run nimsync-stats --help for usage.");
    return 2;
  }

  if (args[0] !== "--watch") {
    await showStats();
    return 0;
  }
  while (true) {
    await showStats();
    await new Promise((resolve) => setTimeout(resolve, WATCH_INTERVAL_MS));
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(`nimsync-stats: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}