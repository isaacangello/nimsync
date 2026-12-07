// nimsync uninstall --provider <id> — remove a provider from the config.
//
// Remove `providers.<id>` with a surgical JSONC edit, preserving the rest of the
// file byte for byte, including comments. Also clears its provenance and profile.
//
// Never changes the user's persistent environment variables.
//
// exit 0 = removed | 1 = canceled/nothing to do | 2 = error

import { readFileSync } from "node:fs";
import { parse } from "jsonc-parser";
import { defaultConfigPath, readConfig, removeProviderBlock, configuredModels } from "../core/config";
import { clearManaged, removeCustomProfile, allCustomProfiles } from "../core/managed";
import { C } from "../core/context";
import { confirmWrite, printJson } from "./prompt";
import type { CliOptions } from "../types";

export async function runUninstall(opts: CliOptions): Promise<number> {
  const configPath = opts.config ?? defaultConfigPath();
  if (!opts.provider) {
    console.error("Usage: nimsync uninstall --provider <id>");
    return 2;
  }

  // Check that the provider exists before resolveProfile(), which can throw for
  // IDs that are neither built-in nor registered custom profiles.
  const providerIds = listProviderIds(configPath);
  if (!providerIds.includes(opts.provider)) {
    console.error(`${C.red}Provider "${opts.provider}" is not in the config:${C.reset} ${configPath}`);
    if (providerIds.length > 0) {
      console.error(`${C.dim}Present:${C.reset} ${providerIds.join(", ")}`);
    }
    return 1;
  }

  const cfg = readConfig(configPath, opts.provider, opts.profile);
  const providerId = cfg.providerId;
  const profile = cfg.profile;
  const models = configuredModels(cfg);
  const isCustom = allCustomProfiles().some((p) => p.providerId === providerId);

  // ---- --json mode: print the plan without writing
  if (opts.json) {
    printJson({
      command: "uninstall",
      provider: providerId,
      profile: profile.name,
      models: models.length,
      custom: isCustom,
      written: false,
    });
    return 0;
  }

  console.log(`${C.bold}nimsync uninstall${C.reset} — ${providerId} ${C.dim}(${profile.label})${C.reset}`);
  console.log(`  ${C.red}−${C.reset} provider block in ${configPath} ${C.dim}(${models.length} model(s))${C.reset}`);
  console.log(`  ${C.red}−${C.reset} provider provenance in managed.json`);
  if (isCustom) {
    console.log(`  ${C.red}−${C.reset} custom profile in profiles.json`);
  }
  console.log(`\n  ${C.dim}the user's environment variable is untouched; remove it separately if desired${C.reset}`);

  if (opts.dryRun) {
    console.log(`\n${C.dim}--- dry run: nothing was written ---${C.reset}`);
    return 0;
  }

  if (!(await confirmWrite(opts, `Remove provider "${providerId}" from the config? (y/n) `))) {
    console.log(`${C.dim}Canceled; nothing was written.${C.reset}`);
    return 1;
  }

  const result = removeProviderBlock(configPath, providerId);
  if (!result) {
    console.log(`${C.yellow}Provider "${providerId}" is not in the config; nothing to do.${C.reset}`);
    return 1;
  }
  const cleared = clearManaged(profile);
  if (isCustom) removeCustomProfile(providerId);

  console.log(`${C.green}✓ Provider "${providerId}" removed${C.reset} — backup: ${C.dim}${result.backup}${C.reset}`);
  console.log(`  ${C.dim}Provenance entries cleared: ${cleared}${C.reset}`);
  if (isCustom) console.log(`  ${C.dim}Custom profile unregistered.${C.reset}`);
  console.log(`\n${C.dim}Next step: restart the OpenCode service.${C.reset}`);
  return 0;
}


/** List provider IDs in the config for clear error messages. */
function listProviderIds(path: string): string[] {
  try {
    const data = parse(readFileSync(path, "utf8")) as { providers?: Record<string, unknown> } | undefined;
    return Object.keys(data?.providers ?? {});
  } catch {
    return [];
  }
}
