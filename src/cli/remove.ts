// nimsync remove <id...> — remove model IDs from the config.
//
// Unlike `update`, which removes only models confirmed unavailable by a probe,
// this command removes IDs chosen by the user, including active models.
// Provenance is cleared so a model can be offered again if it returns.
//
// exit 0 = removed | 1 = nothing removed | 2 = error

import { defaultConfigPath, readConfig, configuredModels, applyConfigEdits } from "../core/config";
import { allManaged } from "../core/managed";
import { C } from "../core/context";
import { confirmWrite, printJson } from "./prompt";
import type { CliOptions } from "../types";
import { normKey } from "../core/normalize";

export async function runRemove(opts: CliOptions): Promise<number> {
  const ids = (opts.modelIds ?? []).map((s) => s.trim()).filter(Boolean);
  if (ids.length === 0) {
    console.error("Usage: nimsync remove <model-id> [<model-id> ...] [--provider <id>]");
    return 2;
  }

  const cfg = readConfig(opts.config ?? defaultConfigPath(), opts.provider, opts.profile);
  const configured = configuredModels(cfg);
  const byNorm = new Map(configured.map((id) => [normKey(id), id] as const));
  const managedIds = new Set(allManaged(cfg.profile).map(([id]) => normKey(id)));

  const found: string[] = [];
  const missing: string[] = [];
  for (const id of ids) {
    const real = byNorm.get(normKey(id));
    if (real) found.push(real);
    else missing.push(id);
  }

  if (missing.length > 0) {
    console.error(`${C.red}Not configured:${C.reset} ${missing.join(", ")}`);
    console.error(`${C.dim}Models configured for this provider (${configured.length}):${C.reset}`);
    console.error(`  ${configured.join("\n  ")}`);
    return 1;
  }
  if (found.length === 0) {
    console.log(`${C.yellow}Nothing to remove.${C.reset}`);
    return 1;
  }

  const manuals = found.filter((id) => !managedIds.has(normKey(id)));

  // ---- --json mode: print the plan without writing
  if (opts.json) {
    printJson({
      command: "remove",
      provider: cfg.providerId,
      profile: cfg.profile.name,
      removed: found,
      manual: manuals,
      written: false,
    });
    return 0;
  }

  console.log(`${C.bold}nimsync remove${C.reset} — ${cfg.profile.label} ${C.dim}(${cfg.providerId})${C.reset}`);
  for (const id of found) {
    const tag = managedIds.has(normKey(id)) ? `${C.cyan}managed${C.reset}` : `${C.yellow}manual${C.reset}`;
    console.log(`  ${C.red}-${C.reset} ${id} ${C.dim}(${tag})${C.reset}`);
  }
  if (manuals.length > 0) {
    console.log(
      `\n${C.yellow}Warning:${C.reset} ${manuals.length} model(s) are not nimsync-managed and will be removed from the config.`
    );
  }

  if (opts.dryRun) {
    console.log(`\n${C.dim}--- dry run: nothing was written ---${C.reset}`);
    console.log(`  ${found.join(", ")}`);
    return 0;
  }

  if (!(await confirmWrite(opts, `Remove ${found.length} model(s) from the config? (y/n) `))) {
    console.log(`${C.dim}Canceled; nothing was written.${C.reset}`);
    return 1;
  }

  const result = applyConfigEdits(cfg.path, cfg, [], found);
  console.log(
    `${C.green}✓ Removed ${result.removed.length} model(s)${C.reset} — backup: ${C.dim}${result.backup}${C.reset}`
  );
  for (const r of result.removed) console.log(`  ${C.red}-${C.reset} ${r}`);
  console.log(`\n${C.dim}Next step: restart the OpenCode service.${C.reset}`);
  return 0;
}
