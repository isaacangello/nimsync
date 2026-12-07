// nimsync add <id...> — manually add model IDs.
//
// Unlike `update --all`, this command accepts IDs explicitly. Probing is
// required by default; an unresponsive model is not added to the config.
//
// exit 0 = success | 1 = no IDs added | 2 = error

import { defaultConfigPath, readConfig, configuredModels, applyConfigEdits, type AddSpec } from "../core/config";
import { resolveEnv } from "../core/env";
import { fetchModelsDev } from "../sources/modelsdev";
import { probeChatModel } from "../sources/slugmap";
import { effortValues } from "../core/diff";
import { C } from "../core/context";
import { confirmWrite, printJson } from "./prompt";
import type { CliOptions } from "../types";
import type { ModelsDevModel } from "../types";
import { normKey } from "../core/normalize";

interface Candidate {
  id: string;
  meta?: ModelsDevModel;
  verdict?: "alive" | "alive-paid" | "alive-quota" | "gone" | "inconclusive";
  accepted: boolean;
  reason?: string;
  paid?: boolean;
}

export async function runAdd(opts: CliOptions): Promise<number> {
  const ids = (opts.modelIds ?? []).map((s) => s.trim()).filter(Boolean);
  if (ids.length === 0) {
    console.error("Usage: nimsync add <model-id> [<model-id> ...] [--provider <id>]");
    return 2;
  }

  const cfg = readConfig(opts.config ?? defaultConfigPath(), opts.provider, opts.profile);
  const profile = cfg.profile;
  const configured = new Set(configuredModels(cfg).map(normKey));

  // ---- provider catalog metadata (name, limits, reasoning_effort)
  const meta = await fetchModelsDev(Boolean(opts.refresh), profile.catalogId);
  const metaByNorm = new Map<string, ModelsDevModel>();
  for (const [id, m] of Object.entries(meta)) metaByNorm.set(normKey(id), m);

  // ---- API key (required for probing)
  const apiKey = profile.envKeys.map((k) => resolveEnv(k)).find(Boolean);

  const candidates: Candidate[] = [];
  for (const id of ids) {
    if (configured.has(normKey(id))) {
      candidates.push({ id, accepted: false, reason: "already configured" });
      continue;
    }
    const m = metaByNorm.get(normKey(id));
    const cand: Candidate = { id, meta: m, accepted: false };
    // --no-probe: add without probing or requiring a key
    if (opts.noProbe) {
      cand.accepted = true;
      cand.reason = "added without probing (--no-probe)";
      candidates.push(cand);
      continue;
    }
    if (!apiKey) {
      cand.reason = `no ${profile.label} key available for probing (use --no-probe to add without confirmation)`;
      candidates.push(cand);
      continue;
    }
    const verdict = await probeChatModel(apiKey, id, opts.timeoutMs ? Number(opts.timeoutMs) : 20_000, profile);
    cand.verdict = verdict;
    if (verdict === "alive" || verdict === "alive-quota") {
      cand.accepted = true;
      cand.reason = verdict === "alive-quota" ? "returned 429 (alive, quota-limited)" : "responded";
    } else if (verdict === "alive-paid") {
      // The ID was explicitly requested; add it with a warning.
      cand.accepted = true;
      cand.paid = true;
      cand.reason = "route is active but requires a balance (403); added by explicit request";
    } else if (verdict === "gone") {
      cand.reason = "probe confirmed the route is gone (404/410); not added";
    } else {
      cand.reason = "probe inconclusive (queue/network); retry or use --no-probe";
    }
    candidates.push(cand);
  }

  const accepted = candidates.filter((c) => c.accepted);
  const refused = candidates.filter((c) => !c.accepted);

  const specs: AddSpec[] = accepted.map((c) => ({
    id: c.id,
    name: c.meta?.name ?? c.id,
    context: c.meta?.limit?.context,
    output: c.meta?.limit?.output,
    variants: effortValues(c.meta, profile),
    paid: c.paid,
  }));

  // ---- --json mode: print the plan without writing
  if (opts.json) {
    printJson({
      command: "add",
      provider: cfg.providerId,
      profile: profile.name,
      added: specs.map((s) => s.id),
      refused: refused.map((c) => ({ id: c.id, reason: c.reason })),
      written: false,
    });
    return accepted.length > 0 ? 0 : 1;
  }

  // ---- show the plan before applying
  console.log(`${C.bold}nimsync add${C.reset} — ${profile.label} ${C.dim}(${cfg.providerId})${C.reset}`);
  for (const c of candidates) {
    const mark = c.accepted ? `${C.green}+${C.reset}` : `${C.red}✗${C.reset}`;
    const tag = c.paid ? ` ${C.magenta}[$]${C.reset}` : "";
    console.log(`  ${mark} ${c.id}${tag} ${C.dim}— ${c.reason ?? ""}${C.reset}`);
  }
  if (accepted.length === 0) {
    console.log(`\n${C.yellow}Nothing to add.${C.reset}`);
    return 1;
  }

  if (opts.dryRun) {
    console.log(`\n${C.dim}--- dry run: nothing was written ---${C.reset}`);
    console.log(`  ${accepted.map((s) => s.id).join(", ")}`);
    return 0;
  }

  // ---- confirmation (TTY); changes are never applied implicitly
  if (!(await confirmWrite(opts, `Add ${accepted.length} model(s)? (y/n) `))) {
    console.log(`${C.dim}Canceled; nothing was written.${C.reset}`);
    return 1;
  }

  const result = applyConfigEdits(cfg.path, cfg, specs, []);
  console.log(
    `${C.green}✓ Added ${result.added.length} model(s)${C.reset} — backup: ${C.dim}${result.backup}${C.reset}`
  );
  for (const a of result.added) console.log(`  ${C.green}+${C.reset} ${a}`);
  if (refused.length > 0) {
    console.log(`\n${C.yellow}${refused.length} model(s) refused.${C.reset}`);
  }
  console.log(`\n${C.dim}Next step: restart the OpenCode service.${C.reset}`);
  return 0;
}
