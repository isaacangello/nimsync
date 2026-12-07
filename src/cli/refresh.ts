// nimsync refresh-meta — update metadata for models already in the config.
//
// Recalculate `limit.context`, `limit.output`, and `variants` (reasoning_effort)
// from models.dev and preview the diff before writing.
//
// Safety rules:
//   - Never change `name` (respect manual renames).
//   - Never change `settings` (per-model API keys).
//   - Only update nimsync-managed models by default; --all includes manual models.
//   - Skip and report models missing catalog metadata.
//
// exit 0 = up to date or updated | 1 = usage error | 2 = error

import { defaultConfigPath, readConfig, configuredModels, applyMetaUpdates, type MetaUpdate } from "../core/config";
import { allManaged } from "../core/managed";
import { fetchModelsDev } from "../sources/modelsdev";
import { effortValues } from "../core/diff";
import { C } from "../core/context";
import { confirmWrite, printJson } from "./prompt";
import type { CliOptions, ModelsDevModel } from "../types";
import { normKey } from "../core/normalize";

interface DiffLine {
  id: string;
  changes: string[];
}

const fmtTokens = (n?: number): string => (n == null ? "—" : n >= 1024 ? `${Math.round(n / 1024)}K` : `${n}`);

export async function runRefreshMeta(opts: CliOptions): Promise<number> {
  const cfg = readConfig(opts.config ?? defaultConfigPath(), opts.provider, opts.profile);
  const profile = cfg.profile;
  const configured = configuredModels(cfg);
  const managedIds = new Set(allManaged(profile).map(([id]) => normKey(id)));

  const meta = await fetchModelsDev(Boolean(opts.refresh), profile.catalogId);
  const metaByNorm = new Map<string, ModelsDevModel>();
  for (const [id, m] of Object.entries(meta)) metaByNorm.set(normKey(id), m);

  // Current limit and variant values in the config.
  const providers = cfg.data.providers as Record<string, {
    models?: Record<string, { limit?: { context?: number; output?: number }; variants?: Array<{ id: string }> }>;
  }>;
  const current = providers?.[cfg.providerId]?.models ?? {};

  const diffs: DiffLine[] = [];
  const updates: MetaUpdate[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];
  const reductions: Array<{ id: string; reasons: string[] }> = [];

  for (const id of configured) {
    if (!opts.all && !managedIds.has(normKey(id))) {
      skipped.push({ id, reason: "not nimsync-managed (use --all to include)" });
      continue;
    }
    const m = metaByNorm.get(normKey(id));
    if (!m) {
      skipped.push({ id, reason: "no models.dev metadata" });
      continue;
    }
    const now = current[id];
    const changes: string[] = [];
    const upd: MetaUpdate = { id };

    // ---- limit.context / limit.output
    const wantContext = m.limit?.context;
    const wantOutput = m.limit?.output;
    const haveContext = now?.limit?.context;
    const haveOutput = now?.limit?.output;
    const limit: { context?: number; output?: number } = {};
    // Lowering a manually adjusted limit can break a user's setup. Only raise
    // limits by default; --allow-lower opts into reductions.
    const lowerSkipped: string[] = [];
    if (wantContext != null && wantContext !== haveContext) {
      if (haveContext != null && wantContext < haveContext && !opts.allowLower) {
        lowerSkipped.push(`context ${fmtTokens(haveContext)} → ${fmtTokens(wantContext)} (reduction; use --allow-lower)`);
      } else {
        changes.push(`context ${fmtTokens(haveContext)} → ${fmtTokens(wantContext)}`);
        limit.context = wantContext;
      }
    }
    if (wantOutput != null && wantOutput !== haveOutput) {
      if (haveOutput != null && wantOutput < haveOutput && !opts.allowLower) {
        lowerSkipped.push(`output ${fmtTokens(haveOutput)} → ${fmtTokens(wantOutput)} (reduction; use --allow-lower)`);
      } else {
        changes.push(`output ${fmtTokens(haveOutput)} → ${fmtTokens(wantOutput)}`);
        limit.output = wantOutput;
      }
    }
    if (Object.keys(limit).length > 0) upd.limit = limit;

    // ---- variants (reasoning_effort)
    const wantVariants = effortValues(m, profile);
    const haveVariants = (now?.variants ?? []).map((v) => v.id);
    if (wantVariants.length > 0) {
      const same =
        wantVariants.length === haveVariants.length && wantVariants.every((v, i) => v === haveVariants[i]);
      if (!same) {
        changes.push(
          `variants [${haveVariants.join(", ") || "—"}] → [${wantVariants.join(", ")}]`
        );
        upd.variants = wantVariants;
      }
    }

    if (changes.length > 0) {
      diffs.push({ id, changes });
      updates.push(upd);
    }
    if (lowerSkipped.length > 0) {
      reductions.push({ id, reasons: lowerSkipped });
    }
  }

  console.log(`${C.bold}nimsync refresh-meta${C.reset} — ${profile.label} ${C.dim}(${cfg.providerId})${C.reset}`);
  console.log(`  ${C.dim}${configured.length} configured model(s) · catalog: ${profile.catalogId}${C.reset}`);

  // ---- --json mode: print the plan without writing
  if (opts.json) {
    printJson({
      command: "refresh-meta",
      provider: cfg.providerId,
      profile: profile.name,
      updates: diffs,
      skipped,
      reductions,
      written: false,
    });
    return 0;
  }

  if (diffs.length === 0) {
    console.log(`\n${C.green}✓ Metadata is up to date; nothing to change.${C.reset}`);
    if (skipped.length > 0) reportSkipped(skipped);
    if (reductions.length > 0) reportReductions(reductions);
    return 0;
  }

  console.log(`\n${C.bold}diff${C.reset} (${diffs.length} model(s)):`);
  for (const d of diffs) {
    console.log(`  ${C.cyan}${d.id}${C.reset}`);
    for (const c of d.changes) console.log(`      ${C.dim}${c}${C.reset}`);
  }
  if (skipped.length > 0) reportSkipped(skipped);
  if (reductions.length > 0) reportReductions(reductions);

  if (opts.dryRun) {
    console.log(`\n${C.dim}--- dry run: nothing was written ---${C.reset}`);
    return 0;
  }

  if (!(await confirmWrite(opts, `Apply changes to ${diffs.length} model(s)? (y/n) `))) {
    console.log(`${C.dim}Canceled; nothing was written.${C.reset}`);
    return 1;
  }

  const result = applyMetaUpdates(cfg.path, cfg, updates);
  console.log(
    `${C.green}✓ Updated metadata for ${result?.updated.length ?? 0} model(s)${C.reset} — backup: ${C.dim}${result?.backup}${C.reset}`
  );
  console.log(`\n${C.dim}Next step: restart the OpenCode service.${C.reset}`);
  return 0;
}

function reportSkipped(skipped: Array<{ id: string; reason: string }>): void {
  if (skipped.length === 0) return;
  console.log(`\n${C.dim}Skipped (${skipped.length}):${C.reset}`);
  for (const s of skipped) console.log(`  ${C.dim}· ${s.id} — ${s.reason}${C.reset}`);
}

/** Limit reductions that require --allow-lower. */
function reportReductions(reductions: Array<{ id: string; reasons: string[] }>): void {
  if (reductions.length === 0) return;
  console.log(`\n${C.yellow}Limit reductions not applied (${reductions.length}):${C.reset}`);
  for (const r of reductions) {
    console.log(`  ${C.yellow}~${C.reset} ${r.id}`);
    for (const reason of r.reasons) console.log(`      ${C.dim}${reason}${C.reset}`);
  }
}
