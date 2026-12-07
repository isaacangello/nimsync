// nimsync update — apply additions and removals with backup and validation.
//
// Modes:
//   update --yes              → remove unavailable models; additions require --all
//   update --yes --all        → remove unavailable models and add all eligible chat models
//   update (TTY)              → interactive prompts for removals and additions
//   update --dry-run          → preview the plan without writing
//   update --json             → print a machine-readable plan without writing

import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { configuredModels, applyConfigEdits, previewEdits, type AddSpec } from "../core/config";
import { seedFromConfigured, syncNameMarkers } from "../core/names";
import { envNameForModel } from "../core/normalize";
import { userEnvSetupInstruction } from "../core/env";
import { loadContext, C } from "../core/context";
import { effortValues } from "../core/diff";
import { addableRows, removableRows, deprecatingConfigured } from "../types";
import type { CliOptions, ModelRow } from "../types";


export async function runUpdate(opts: CliOptions): Promise<number> {
  if (!opts.provider && !opts.profile) {
    console.error(`update operates on one provider; run nimsync check first, then:`);
    console.error(`  nimsync update --provider <id> [--yes] [--all]${opts.includePaid ? " [--include-paid]" : ""}`);
    return 2;
  }
  const ctx = await loadContext(opts);
  const { report, profile } = ctx;
  const interactive = Boolean(stdin.isTTY) && !opts.yes && !opts.json;

  const plannedRemoves = removableRows(report).map((r) => r.id);
  let plannedAdds: AddSpec[] = addableRows(report).map((r) => toAddSpec(r, profile));
  const deprecating = deprecatingConfigured(report);

  if (plannedAdds.length === 0 && !opts.includePaid && profile.freeFilter) {
    const paidCandidates = report.noFreeEndpoint.filter((r) => r.status === "notfree").length;
    if (paidCandidates > 0) {
      console.log(
        `  ${C.dim}${paidCandidates} paid model(s) are outside the whitelist; opt in with --include-paid${C.reset}`
      );
    }
  }

  // ---- decide whether to remove unavailable models
  if (plannedRemoves.length > 0) {
    if (opts.dryRun || opts.json) {
      // Preview only.
    } else if (!interactive && !opts.yes) {
      console.error("Models are marked for removal; use --yes to accept defaults or run interactively in a TTY.");
      return 2;
    } else if (interactive) {
      console.log(`${C.red}Unavailable models (confirmed by probing ${profile.label}):${C.reset}`);
      for (const r of removableRows(report)) console.log(`  - ${r.id} ${C.dim}— ${r.note ?? ""}${C.reset}`);
      const ans = await ask(`Remove ${plannedRemoves.length} model(s)? [Y/n] `);
      if (/^n/i.test(ans)) plannedRemoves.length = 0;
    }
  }

  // ---- decide whether to add new models
  if (plannedAdds.length > 0) {
    if (opts.all) {
      // Keep every eligible model.
    } else if (opts.yes) {
      plannedAdds = []; // --yes without --all is conservative.
    } else if (interactive) {
      const eligibility = profile.hasSite ? "Free Endpoint" : profile.freeFilter ? "free" : "eligible";
      console.log(`${C.green}New models available (${eligibility}; probe passed):${C.reset}`);
      plannedAdds.forEach((s, i) =>
        console.log(
          `  ${i + 1}. ${s.paid ? `${C.magenta}[$]${C.reset} ` : ""}${s.id} ${C.dim}[${s.variants?.join("/") ?? "no effort"}]${C.reset}`
        )
      );
      const ans = await ask("Add: (a)ll / (c)hoose / (n)one? [a/c/n] ");
      if (/^n/i.test(ans)) {
        plannedAdds = [];
      } else if (/^c/i.test(ans)) {
        const pick = await ask("Enter comma-separated numbers (e.g. 1,3,4): ");
        const idx = new Set(
          pick
            .split(",")
            .map((s) => Number(s.trim()))
            .filter((n) => Number.isInteger(n) && n >= 1 && n <= plannedAdds.length)
        );
        plannedAdds = plannedAdds.filter((_, i) => idx.has(i + 1));
      }
      // Ask which key each selected model should use.
      for (const spec of plannedAdds) {
        const cred = await ask(
          `Key for ${C.cyan}${spec.id}${C.reset}: (p)rovider ${profile.envKeys.join("/")} / (d)edicated ${envNameForModel(spec.id, profile.dedicatedKeyPrefix)}? [P/d] `
        );
        if (/^d/i.test(cred)) {
          spec.credEnv = envNameForModel(spec.id, profile.dedicatedKeyPrefix);
          console.log(`  ${C.dim}${userEnvSetupInstruction(spec.credEnv, profile.keyExample)}${C.reset}`);
        }
      }
    } else if (opts.json) {
      // Plan to use the provider key.
    }
  }

  if (deprecating.length > 0 && !opts.json) {
    console.log(`\n${C.yellow}Warning — configured models are being deprecated (no automatic changes):${C.reset}`);
    for (const r of deprecating) {
      const when = r.deprecationDays != null ? `Deprecation in ${r.deprecationDays}d` : r.note ?? "";
      console.log(`  ~ ${r.id} ${C.dim}— ${when}${C.reset}`);
    }
  }

  const total = plannedAdds.length + plannedRemoves.length;
  if (total === 0) {
    if (opts.json) {
      console.log(JSON.stringify({ adds: [], removes: [], renames: [] }, null, 2));
      return 0;
    }
    // Keep profile markers in sync even when there are no model changes.
    const nameSync = syncNames(loadConfigForWrite(opts));
    if (nameSync.renamed.length === 0) {
      console.log("Nothing to do — config already matches the current rules.");
      return 0;
    }
    console.log(
      `${C.cyan}✦${C.reset} Applied marker "${profile.marker}" to ${nameSync.renamed.length} model(s) — backup: ${C.dim}${nameSync.backup}${C.reset}`
    );
    if (nameSync.manual.length > 0) {
      console.log(`  ${C.dim}Manual renames preserved: ${nameSync.manual.join(", ")}${C.reset}`);
    }
    return 0;
  }

  // ---- preview or apply the plan
  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          adds: plannedAdds.map((a) => ({ id: a.id, credEnv: a.credEnv ?? profile.initApiKeyEnv })),
          removes: plannedRemoves,
        },
        null,
        2
      )
    );
    return 0;
  }

  if (opts.dryRun) {
    const preview = previewEdits(cfgForPreview(opts), plannedAdds, plannedRemoves);
    console.log(`${C.dim}--- config preview (dry run; nothing was written) ---${C.reset}`);
    console.log(preview);
    return 0;
  }

  const cfg = loadConfigForWrite(opts);
  const result = applyConfigEdits(cfg.path, cfg, plannedAdds, plannedRemoves);
  console.log(
    `${C.green}✓ Config updated${C.reset} (+${result.added.length} / -${result.removed.length}) — backup: ${C.dim}${result.backup}${C.reset}`
  );
  if (plannedRemoves.length > 0) {
    console.log(`  ${C.yellow}Removed:${C.reset} ${result.removed.join(", ")}`);
  }
  if (plannedAdds.length > 0) {
    console.log(`  ${C.green}Added:${C.reset} ${result.added.join(", ")}`);
  }
  // Add missing markers to managed models, including those just added.
  const nameSync = syncNames(readConfig(cfg.path, cfg.providerId, cfg.profile.name));
  if (nameSync.renamed.length > 0) {
    console.log(
      `  ${C.cyan}✦${C.reset} Applied marker "${profile.marker}" to ${nameSync.renamed.length} model(s) — backup: ${C.dim}${nameSync.backup}${C.reset}`
    );
  }
  if (nameSync.manual.length > 0) {
    console.log(`  ${C.dim}Manual renames preserved: ${nameSync.manual.join(", ")}${C.reset}`);
  }
  console.log(
    `\n${C.dim}Next step: ${C.reset}opencode service restart${C.dim} — the daemon resolves {env:...} at startup${C.reset}`
  );
  return 0;
}

/** Seed configured model provenance and ensure markers in a single write. */
function syncNames(cfg: ReturnType<typeof readConfig>) {
  seedFromConfigured(cfg);
  return syncNameMarkers(cfg) ?? { renamed: [], manual: [] };
}

function toAddSpec(row: ModelRow, profile: import("../core/profile").ProviderProfile): AddSpec {
  return {
    id: row.apiId ?? row.id, // Use the probed API ID when it differs from the catalog slug.
    name: row.name,
    context: row.meta?.limit?.context,
    output: row.meta?.limit?.output,
    variants: effortValues(row.meta, profile),
    paid: row.paidModel,
  };
}

// Re-read the config when previewing/writing in case the report took a while.
import { readConfig, defaultConfigPath } from "../core/config";
function cfgForPreview(opts: CliOptions) {
  return readConfig(opts.config ?? defaultConfigPath(), opts.provider, opts.profile);
}
function loadConfigForWrite(opts: CliOptions) {
  return readConfig(opts.config ?? defaultConfigPath(), opts.provider, opts.profile);
}

/** Prompt interactively; resolve with an empty answer on EOF instead of hanging. */
async function ask(prompt: string): Promise<string> {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    return await new Promise<string>((resolve) => {
      let settled = false;
      const finish = (v: string): void => {
        if (settled) return;
        settled = true;
        resolve(v.trim());
      };
      rl.once("close", () => finish(""));
      rl.question(prompt).then(
        (answer) => finish(answer),
        () => finish("")
      );
    });
  } finally {
    rl.close();
  }
}
