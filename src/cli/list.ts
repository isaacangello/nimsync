// nimsync list — show configured models and their provenance.
// Read-only and offline: reads the OpenCode config and nimsync state.
// Always exits with code 0.

import { defaultConfigPath, readConfig, configuredNames } from "../core/config";
import { managedByNormKey, hasMarker } from "../core/managed";
import { normKey } from "../core/normalize";
import type { CliOptions } from "../types";

const C = { reset: "\x1b[0m", dim: "\x1b[2m", cyan: "\x1b[36m", green: "\x1b[32m", bold: "\x1b[1m" };

function fmtDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "?" : d.toLocaleDateString("en-US");
}

export async function runList(opts: CliOptions): Promise<number> {
  const cfg = readConfig(opts.config ?? defaultConfigPath(), opts.provider, opts.profile);
  const names = configuredNames(cfg);
  // Normalize IDs so k3_1-pro provenance matches k3.1-pro in the config.
  const managed = managedByNormKey(cfg.profile);

  const rows = Object.entries(names).map(([id, name]) => {
    const m = managed.get(normKey(id));
    return { id, name, m };
  });
  rows.sort((a, b) => (b.m ? 1 : 0) - (a.m ? 1 : 0) || a.id.localeCompare(b.id));

  console.log(`${C.bold}nimsync list${C.reset} — ${rows.length} model(s) in ${cfg.path} (provider: ${cfg.providerId})\n`);

  const unmanaged = rows.filter((r) => !r.m);
  if (unmanaged.length > 0 && !rows.some((r) => r.m)) {
    // Nothing is registered as managed yet; suggest migration.
    console.log(`  ${C.dim}No models are registered as managed; run nimsync update to migrate them.${C.reset}\n`);
  }

  for (const r of rows) {
    if (r.m) {
      const via = r.m.entry.via === "add" ? "nimsync" : "migration";
      console.log(
        `  ${C.cyan}✦${C.reset} ${r.name}${C.dim}  (${r.id}) — ${via} ${r.m.entry.version} em ${fmtDate(r.m.entry.addedAt)}${C.reset}`
      );
    } else {
      console.log(`  ${C.dim}·${C.reset} ${r.name} ${C.dim}(${r.id}) — manual/untracked${C.reset}`);
    }
  }

  const marked = rows.filter((r) => hasMarker(r.name, cfg.profile)).length;
  const managedRows = rows.filter((r) => r.m).length;
  console.log(
    `\n  ${C.green}${managedRows}${C.reset} managed by nimsync · ${marked} show the "${C.cyan}${cfg.profile.marker.trim()}${C.reset}" marker in OpenCode /models`
  );
  if (marked < managedRows) {
    console.log(`  ${C.dim}→ run nimsync update to add missing markers${C.reset}`);
  }
  return 0;
}
