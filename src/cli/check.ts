// nimsync check — reports across four sections; never writes.
// Without --profile/--provider, checks every configured provider (free first).
// exit 0 = no changes | 1 = pending changes | 2 = error

import { formatReport, loadContext, loadContextAll, C } from "../core/context";
import { defaultConfigPath, readConfig, configuredModels } from "../core/config";
import { managedIdSet } from "../core/managed";
import { normKey } from "../core/normalize";
import { addableRows, removableRows, deprecatingConfigured } from "../types";
import type { CliOptions } from "../types";

export async function runCheck(opts: CliOptions): Promise<number> {
  if (!opts.provider && !opts.profile) return runCheckAll(opts);
  return runCheckSingle(opts);
}

/** Multi-provider: one report per configured provider, free first. */
async function runCheckAll(opts: CliOptions): Promise<number> {
  const loads = await loadContextAll(opts);
  const active = loads.filter((l) => l.ctx);
  const skipped = loads.filter((l) => !l.ctx);

  if (active.length === 0) {
    console.log(`${C.bold}nimsync check${C.reset} — no manageable providers are configured.`);
    console.log(`${C.dim}  Run nimsync providers to see available providers or nimsync init to configure one.${C.reset}`);
    for (const s of skipped) {
      if (s.error) console.log(`  ${C.red}${s.profile.label}: ${s.error}${C.reset}`);
    }
    return 0;
  }

  console.log(`${C.bold}nimsync check${C.reset} — ${active.length} configured provider(s) (free first)\n`);
  let pending = 0;
  let lastExit = 0;
  active.forEach((l, i) => {
    const ctx = l.ctx!;
    if (i > 0) console.log(`\n${C.dim}${"─".repeat(72)}${C.reset}`);
    const code = printSingleReport(ctx, opts, /*header*/ true);
    if (code === 1) lastExit = 1;
    pending += addableRows(ctx.report).length + removableRows(ctx.report).length + deprecatingConfigured(ctx.report).length;
  });

  const skipLines = skipped.map((s) => {
    if (s.reason === "not-in-config") return `${C.dim}· ${s.profile.label} — not in the config (nimsync init --profile ${s.profile.name})${C.reset}`;
    if (s.reason === "no-key") return `${C.dim}· ${s.profile.label} — no key${s.profile.getKeyUrl ? ` (${s.profile.getKeyUrl})` : ""}${C.reset}`;
    return `${C.yellow}· ${s.profile.label} — ${s.error ?? "error"}${C.reset}`;
  });
  if (skipLines.length) {
    console.log(`\n${C.bold}not checked:${C.reset}`);
    skipLines.forEach((l) => console.log(`  ${l}`));
  }

  if (pending === 0) {
    console.log(`\n${C.green}All clear — config matches the catalogs.${C.reset}`);
    return lastExit;
  }
  console.log(
    `\n${C.yellow}${pending} pending change(s).${C.reset} Run ${C.cyan}nimsync update --profile <provider>${C.reset} (or the TUI: ${C.cyan}nimsync --profile <provider>${C.reset}).`
  );
  return 1;
}

function runCheckSingle(opts: CliOptions): Promise<number> {
  return (async () => {
    const ctx = await loadContext(opts);
    return printSingleReport(ctx, opts, false);
  })();
}

function printSingleReport(
  ctx: import("../core/context").SyncContext,
  opts: CliOptions,
  multi: boolean
): number {
  const cacheNote = ctx.fromCache ? `${C.dim} (6-hour cache; --refresh forces a download)${C.reset}` : "";
  if (!multi) {
    console.log(`${C.bold}nimsync${C.reset} — ${ctx.profile.label} catalog × ${ctx.configPath} (provider: ${ctx.providerId})`);
  } else {
    console.log(`${C.bold}${ctx.profile.label}${C.reset} ${C.dim}[${ctx.profile.tier}]${C.reset} ${C.dim}(${ctx.providerId})${C.reset}`);
  }
  console.log(`  ${C.green}✓${C.reset} ${ctx.profile.label} account: ${ctx.report.stats.accountCount} models via /v1/models`);
  console.log(`  ${C.green}✓${C.reset} models.dev: ${ctx.report.stats.metaCount} cataloged (${ctx.profile.catalogId})${ctx.profile.hasSite ? "" : cacheNote}`);
  if (ctx.profile.hasSite) {
    console.log(`  ${C.green}✓${C.reset} site: ${ctx.report.stats.siteCount} cards across ~${Math.ceil(ctx.report.stats.siteCount / 24)} page(s)${cacheNote}`);
  } else {
    console.log(`  ${C.dim}Site cards: not applicable; discovery uses account data, models.dev, and probes.${C.reset}`);
  }
  if (ctx.siteDegraded) {
    console.log(`  ${C.yellow}!${C.reset} Site is degraded (SSR varied; some cards came from the RSC fallback without badges).`);
  }
  console.log(`  ${C.dim}Probes in this run: ${ctx.report.stats.probes}${C.reset}`);
  // Offline provenance information.
  try {
    const cfg = readConfig(opts.config ?? defaultConfigPath(), ctx.providerId, ctx.profile.name);
    const configured = configuredModels(cfg);
    const managedIds = managedIdSet(ctx.profile);
    const managedConfigured = configured.filter((id) => managedIds.has(normKey(id))).length;
    console.log(
      `  ${C.dim}${managedConfigured}/${configured.length} configured models managed by nimsync (nimsync list --provider ${ctx.providerId})${C.reset}`
    );
  } catch {
    // Provenance is informational and must not fail the check.
  }

  if (opts.json) {
    console.log(JSON.stringify({ provider: ctx.providerId, report: ctx.report }, null, 2));
  } else {
    process.stdout.write(formatReport(ctx.report, C, ctx.profile));
  }

  const pending =
    addableRows(ctx.report).length +
    removableRows(ctx.report).length +
    deprecatingConfigured(ctx.report).length;
  if (pending === 0) {
    if (!multi) console.log(`\n${C.green}All clear — config matches the catalog.${C.reset}`);
    return 0;
  }
  if (!multi) {
    console.log(
      `\n${C.yellow}${pending} pending change(s).${C.reset} Run ${C.cyan}nimsync update${C.reset} (or the TUI: ${C.cyan}nimsync${C.reset}).`
    );
  }
  return 1;
}
