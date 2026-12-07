#!/usr/bin/env bun
// nimsync — sync AI providers with the OpenCode model whitelist.
// Free first; freemium paid routes are opt-in.
//
//   nimsync                interactive TUI
//   nimsync providers      provider status (read-only)
//   nimsync init           configure a provider or custom profile
//   nimsync check          report on configured providers (read-only)
//   nimsync update         apply provider changes with backup and rollback
//   nimsync list           show configured models and provenance
//   nimsync doctor         probe configured models with minimal requests

import type { CliOptions } from "./types";
import { isProfileName } from "./core/profile";
import { version as VERSION } from "../package.json";

const HELP = `nimsync v${VERSION} — AI providers ↔ OpenCode (free first)

USAGE
  nimsync [command] [flags]

COMMANDS
  tui (default)   review new, dead, and deprecated models; apply selected changes
  providers       show provider tier, key status, and configuration state
  init            create a provider or run the setup wizard
  check           report on all configured providers (exit 1 = pending changes)
  update          apply provider changes with backup and rollback
  add <id...>     add model IDs after probing
  remove <id...>  remove configured model IDs
  refresh-meta    update limits and variants
  restore         restore a .bak-nimsync-<timestamp> backup (alias: reset)
  uninstall       remove a provider block and its nimsync state
  list            show configured models and provenance (offline)
  doctor          probe each configured model
  export <file>   export providers and nimsync state; omits credential values by default
  import <file>   validate, preview, and merge a transfer archive

BUILT-IN PROVIDERS
  nvidia       free      NVIDIA NIM trial endpoints                 marker " ·NIM"
  google       free      Google AI Studio free quota                marker " ·GEM"
  groq         free      Groq free quota                            marker " ·GROQ"
  openrouter   freemium  only :free IDs by default                  marker " ·OR"
  aihubmix     freemium  only -free/:free IDs by default            marker " ·MIX"
  custom       paid      any OpenAI-compatible gateway

FLAGS
  --profile <name>   nvidia | google | groq | openrouter | aihubmix | custom
  --config <path>    OpenCode config (default: ~/.config/opencode/opencode.jsonc)
  --provider <id>    provider ID from the config; also infers the profile
  --refresh          bypass the six-hour source caches
  --include-paid     include paid freemium routes (opt-in)
  --yes              accept defaults without prompting
  --all              include all eligible additions; refresh-meta also includes manual models
  --dry-run          preview changes without writing
  --json             print structured output; never writes
  --timeout-ms <n>   request timeout in milliseconds
  --no-probe         add model IDs without probing
  --allow-lower      allow refresh-meta to reduce limits
  --backup <id>      restore a backup by timestamp or path
  --latest           restore the most recent backup
  --list             list available backups
  --fix-keys <mode>  doctor: nvidia uses the provider key; empty declares missing names
  --include-secrets  export: include credentials in a password-protected payload

CUSTOM PROVIDER EXAMPLE
  nimsync init --profile custom --provider mygateway \\
    --base-url https://mygateway.example/v1 --key-env MYGATEWAY_API_KEY

TRANSFER
  nimsync export <file> [--include-secrets]
  nimsync import <file> [--dry-run] [--yes]

Semantic versioning: https://semver.org/
`;

function parseArgs(argv: string[]): {
  command?: string;
  args: string[];
  opts: CliOptions;
  help: boolean;
  version: boolean;
} {
  const opts: CliOptions = {};
  const args: string[] = [];
  let command: string | undefined;
  let help = false;
  let version = false;
  const flagsWithArg = new Set([
    "--config",
    "--provider",
    "--profile",
    "--timeout-ms",
    "--base-url",
    "--key-env",
    "--marker",
    "--backup",
    "--fix-keys",
  ]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") help = true;
    else if (a === "-V" || a === "--version") version = true;
    else if (a === "--refresh") opts.refresh = true;
    else if (a === "--yes" || a === "-y") opts.yes = true;
    else if (a === "--all") opts.all = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--restart") opts.restart = true;
    else if (a === "--no-probe") opts.noProbe = true;
    else if (a === "--include-paid") opts.includePaid = true;
    else if (a === "--latest") opts.latest = true;
    else if (a === "--list") opts.listOnly = true;
    else if (a === "--allow-lower") opts.allowLower = true;
    else if (a === "--include-secrets") opts.includeSecrets = true;
    else if (flagsWithArg.has(a)) {
      const value = argv[++i];
      if (!value) throw new Error(`${a} requires a value`);
      if (a === "--config") opts.config = value;
      else if (a === "--provider") opts.provider = value;
      else if (a === "--base-url") opts.baseUrl = value;
      else if (a === "--key-env") opts.keyEnv = value;
      else if (a === "--marker") opts.marker = value;
      else if (a === "--backup") opts.backup = value;
      else if (a === "--fix-keys") {
        if (value !== "nvidia" && value !== "empty") {
          throw new Error(`--fix-keys expects nvidia|empty (received: ${value})`);
        }
        opts.fixKeys = value;
      } else if (a === "--timeout-ms") {
        const timeout = Number(value);
        if (!Number.isFinite(timeout) || timeout <= 0) throw new Error("--timeout-ms must be a positive number");
        opts.timeoutMs = timeout;
      } else {
        if (!isProfileName(value)) {
          throw new Error(`Unknown profile: ${value} (use nvidia|google|groq|openrouter|aihubmix|custom)`);
        }
        opts.profile = value;
      }
    } else if (!a.startsWith("-") && !command) command = a;
    else if (!a.startsWith("-")) args.push(a);
    else throw new Error(`Unknown flag: ${a} (see nimsync --help)`);
  }
  return { command, args, opts, help, version };
}

async function main(): Promise<number> {
  const { command, args, opts, help, version } = parseArgs(process.argv.slice(2));
  if (version) {
    console.log(VERSION);
    return 0;
  }
  if (help) {
    console.log(HELP);
    return 0;
  }
  const cmd = command ?? "tui";
  // add/remove receive model IDs as positional arguments.
  if (cmd === "add" || cmd === "remove") opts.modelIds = args;
  switch (cmd) {
    case "export":
      if (args.length !== 1) throw new Error("Usage: nimsync export <file> [--include-secrets]");
      return await import("./cli/export").then((m) => m.runExport(opts, args[0]));
    case "import":
      if (args.length !== 1) throw new Error("Usage: nimsync import <file>");
      return await import("./cli/import").then((m) => m.runImport(opts, args[0]));
    case "providers":
      return await import("./cli/providers").then((m) => m.runProviders(opts));
    case "init":
      return await import("./cli/init").then((m) => m.runInit(opts));
    case "check":
      return await import("./cli/check").then((m) => m.runCheck(opts));
    case "list":
      return await import("./cli/list").then((m) => m.runList(opts));
    case "update":
      return await import("./cli/update").then((m) => m.runUpdate(opts));
    case "doctor":
      return await import("./cli/doctor").then((m) => m.runDoctor(opts));
    case "add":
      return await import("./cli/add").then((m) => m.runAdd(opts));
    case "remove":
      return await import("./cli/remove").then((m) => m.runRemove(opts));
    case "refresh-meta":
      return await import("./cli/refresh").then((m) => m.runRefreshMeta(opts));
    case "restore":
    case "reset":
      return await import("./cli/restore").then((m) => m.runRestore(opts));
    case "uninstall":
      return await import("./cli/uninstall").then((m) => m.runUninstall(opts));
    case "tui":
      return await import("./tui/app").then((m) => m.runTui(opts));
    default:
      console.error(`Unknown command: ${cmd} (see nimsync --help)`);
      return 2;
  }
}

try {
  process.exitCode = await main();
} catch (err) {
  console.error(`nimsync: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 2;
}
