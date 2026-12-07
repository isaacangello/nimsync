// nimsync doctor — probe every configured model with a minimal request.
// Reports key resolution, latency, and unavailable routes.
//
// --fix-keys <nvidia|empty> handles models with unresolved keys:
//   nvidia → remove settings.apiKey overrides so models use the provider key
//   empty  → declares missing user environment variables as empty for you to fill in
// Both modes show key names, never values.
//
// exit 0 = all checks pass | 1 = model issues | 2 = usage error

import { applyApiKeyStrip, defaultConfigPath, readConfig } from "../core/config";
import { resolvePlaceholder, userEnvLocation } from "../core/env";
import { stdout } from "node:process";
import {
  declareEmptyKeys,
  envNameOf,
  formatKeyReport,
  keyEntries,
  keyResolves,
  keyState,
  planEmptyKeys,
  userEnvKeyNames,
  type KeyEntry,
} from "../core/keys";
import { C } from "../core/context";
import { confirmWrite } from "./prompt";
import type { CliOptions } from "../types";

type Status = "OK" | "timeout" | "error" | "missing key" | "empty";

interface Row {
  id: string;
  status: Status;
  ms: number;
  detail: string;
}

/** Provider/model shape read by doctor. */
interface ProviderShape {
  settings?: Record<string, unknown>;
  models?: Record<string, { modelID?: string; settings?: Record<string, string> }>;
}

export async function runDoctor(opts: CliOptions): Promise<number> {
  const configPath = opts.config ?? defaultConfigPath();
  let cfg = readConfig(configPath, opts.provider, opts.profile);
  const timeoutMs = opts.timeoutMs ?? 60_000;

  // ---- fix keys before probing so checks use the updated key settings
  if (opts.fixKeys) {
    const outcome = await runKeyFix(opts, cfg);
    if (outcome === "planned" || outcome === "cancelled") return outcome === "cancelled" ? 1 : 0;
    if (outcome === "applied") cfg = readConfig(configPath, opts.provider, opts.profile);
  }

  const provider = (cfg.data.providers as Record<string, ProviderShape>)[cfg.providerId];
  const models = provider?.models ?? {};
  const ids = Object.keys(models).sort();

  console.log(`${C.bold}nimsync doctor${C.reset} — ${ids.length} model(s) in ${cfg.providerId} (timeout ${timeoutMs / 1000}s each)`);

  // Print each model as soon as it responds so long trial queues remain visible.
  const rows: Row[] = [];
  const width = Math.max(...ids.map((id) => id.length), 10);
  for (const [i, id] of ids.entries()) {
    const def = models[id] ?? {};
    const providerKey = provider?.settings?.apiKey;
    const override = def.settings?.apiKey; // undefined means use the provider key
    const rawKey = override ?? (typeof providerKey === "string" ? providerKey : "");
    const apiKey = resolvePlaceholder(rawKey) ?? "";

    if (!apiKey) {
      const row = keyProblemRow(id, rawKey, override);
      rows.push(row);
      printRow(row, width);
      continue;
    }

    const baseURL =
      resolvePlaceholder(def.settings?.baseURL ?? String(provider?.settings?.baseURL ?? "")) ??
      cfg.profile.baseURL;
    const upstreamId = def.modelID ?? id;

    progress(i + 1, ids.length, id);
    const start = performance.now();
    const row = await probeModel(id, upstreamId, baseURL, apiKey, timeoutMs, start);
    rows.push(row);
    printRow(row, width);
  }
  clearProgress();

  const ok = rows.filter((r) => r.status === "OK").length;
  const bad = rows.length - ok;
  console.log(
    `\n${C.green}${ok} OK${C.reset} / ${bad > 0 ? C.red : C.green}${bad} with issues${C.reset}`
  );

  // ---- report key names, states, and suggested fixes
  const keyProblems = rows.filter((r) => r.status === "missing key" || r.status === "empty");
  if (keyProblems.length > 0) {
    const entries = keyEntries(provider, cfg.providerId);
    console.log("");
    for (const line of formatKeyReport(entries, userEnvKeyNames(entryNames(entries)))) console.log(line);
    if (!opts.fixKeys) {
      const label = defaultKeyLabel(entries);
      console.log(`\n  ${keyProblems.length} model(s) have unresolved keys. Fix with:`);
      console.log(`    ${C.cyan}nimsync doctor --fix-keys nvidia${C.reset}  use the provider's default key${label ? ` (${label})` : ""}`);
      console.log(`    ${C.cyan}nimsync doctor --fix-keys empty${C.reset}   declare empty user environment variables to fill in`);
    }
  }
  return bad > 0 ? 1 : 0;
}

/** Send a minimal request and return the report row. */
async function probeModel(
  id: string,
  upstreamId: string,
  baseURL: string,
  apiKey: string,
  timeoutMs: number,
  start: number
): Promise<Row> {
  try {
    const res = await fetch(`${baseURL.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: upstreamId,
        messages: [{ role: "user", content: "Reply with exactly: OK" }],
        max_tokens: 64,
        temperature: 0.6,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const ms = Math.round(performance.now() - start);
    if (res.ok) {
      const body = (await res.json().catch(() => ({}))) as { model?: string };
      const alias = body.model && body.model !== upstreamId ? ` · served as ${body.model}` : "";
      return { id, status: "OK", ms, detail: `HTTP 200${alias}` };
    }
    const body = (await res.text()).slice(0, 120).replace(/\s+/g, " ");
    return { id, status: "error", ms, detail: `HTTP ${res.status} — ${body}` };
  } catch (err) {
    const ms = Math.round(performance.now() - start);
    const isTimeout = err instanceof Error && err.name === "TimeoutError";
    return {
      id,
      status: isTimeout ? "timeout" : "error",
      ms,
      detail: isTimeout
        ? `no response in ${timeoutMs / 1000}s (trial queue or unavailable route; adjust with --timeout-ms)`
        : String(err).slice(0, 120),
    };
  }
}

/** Print a report row as soon as the result is available. */
function printRow(row: Row, width: number): void {
  clearProgress();
  const color =
    row.status === "OK"
      ? C.green
      : row.status === "timeout" || row.status === "empty"
        ? C.yellow
        : row.status === "missing key"
          ? C.dim
          : C.red;
  const ms = row.ms > 0 ? `${(row.ms / 1000).toFixed(1)}s` : "  - ";
  console.log(
    `  ${row.id.padEnd(width)}  ${color}${row.status.padEnd(9)}${C.reset} ${ms.padStart(7)}  ${C.dim}${row.detail}${C.reset}`
  );
}

/** Show the model being tested (one updating line in a TTY, one line in a pipe). */
function progress(current: number, total: number, id: string): void {
  if (stdout.isTTY) {
    stdout.write(`  ${C.dim}⟳ ${current}/${total} testing ${id}…${C.reset}\x1b[K`);
  } else {
    console.log(`  ${C.dim}⟳ ${current}/${total} testing ${id}…${C.reset}`);
  }
}

/** Clear the progress line in a TTY. */
function clearProgress(): void {
  if (stdout.isTTY) stdout.write("\r\x1b[K");
}
/** Build a report row when a model's key cannot be resolved. */
function keyProblemRow(id: string, rawKey: string, override: string | undefined): Row {
  if (!rawKey.trim()) {
    const where =
      override !== undefined
        ? "model settings.apiKey is empty in the config"
        : "no settings.apiKey in the model or provider";
    return { id, status: "missing key", ms: 0, detail: where };
  }
  const name = envNameOf(rawKey);
  if (!name) {
    return { id, status: "missing key", ms: 0, detail: "settings.apiKey is empty in the config" };
  }
  const state = keyState(name);
  if (state === "empty") {
    return { id, status: "empty", ms: 0, detail: `{env:${name}} is declared in the user environment but has no value` };
  }
  return { id, status: "missing key", ms: 0, detail: `{env:${name}} is absent from the process and user environments` };
}

function entryNames(entries: KeyEntry[]): string[] {
  return entries.map((e) => e.name).filter((n): n is string => Boolean(n));
}

/** Provider key environment variable name, or an empty string when unavailable. */
function defaultKeyLabel(entries: KeyEntry[]): string {
  return entries.find((e) => e.scope === "provider")?.name ?? "";
}

// ---------- --fix-keys ----------

type FixOutcome = "applied" | "planned" | "none" | "cancelled";

/**
 * Fixes unresolved model keys. `nvidia` uses the provider key with a config
 * backup; `empty` declares missing user variables as empty. Both preview first.
 */
async function runKeyFix(opts: CliOptions, cfg: ReturnType<typeof readConfig>): Promise<FixOutcome> {
  const provider = (cfg.data.providers as Record<string, ProviderShape>)[cfg.providerId];
  const models = provider?.models ?? {};
  const providerRaw = typeof provider?.settings?.apiKey === "string" ? provider.settings.apiKey : "";
  const ids = Object.keys(models).sort();

  // Pending models have no resolvable key override or provider key.
  const pending = ids.filter((id) => !keyResolves(models[id]?.settings?.apiKey ?? providerRaw ?? ""));
  if (pending.length === 0) {
    console.log(`${C.green}✓ No models have unresolved keys.${C.reset}`);
    return "none";
  }

  const mode = opts.fixKeys!;
  const plan =
    mode === "nvidia"
      ? planDefaultKey(pending, models, providerRaw, cfg.providerId)
      : planEmptyDeclarations(pending, models, providerRaw);

  console.log(`${C.bold}nimsync doctor — key repair${C.reset} (--fix-keys ${mode})`);
  console.log(`  ${C.yellow}${pending.length} model(s) with unresolved keys${C.reset} in ${cfg.providerId}`);
  for (const line of plan.lines) console.log(`  ${line}`);

  if (plan.actions.length === 0) {
    console.log(`\n${C.yellow}Nothing can be fixed automatically.${C.reset} ${plan.blocked}`);
    printKeys(provider, cfg.providerId);
    return "none";
  }

  if (opts.dryRun) {
    console.log(`\n${C.dim}--- dry run: no config or user environment changes were made ---${C.reset}`);
    return "planned";
  }
  const question =
    mode === "nvidia"
      ? `Apply changes to ${plan.actions.length} model(s)? (y/n) `
      : `Declare ${plan.actions.length} key(s) in ${userEnvLocation()}? (y/n) `;
  if (!(await confirmWrite(opts, question))) {
    console.log(`${C.dim}Canceled; nothing was written.${C.reset}`);
    return "cancelled";
  }

  if (mode === "nvidia") {
    const result = applyApiKeyStrip(cfg.path, cfg, plan.actions);
    const label = defaultKeyLabel(keyEntries(provider, cfg.providerId));
    console.log(
      `${C.green}✓ ${result?.stripped.length ?? 0} model(s) now use the provider key${label ? ` (${label})` : ""}${C.reset} — backup: ${C.dim}${result?.backup}${C.reset}`
    );
    console.log(
      `  ${C.dim}Warning: models now share a key; a timeout is often the trial queue, not a broken key.${C.reset}`
    );
  } else {
    const result = declareEmptyKeys(plan.actions);
    if (result.added.length === 0) {
      console.log(`${C.dim}All keys were already declared in ${result.path}.${C.reset}`);
    } else {
      console.log(`${C.green}✓ Declared ${result.added.length} empty key variable(s) in ${result.path}.${C.reset}`);
      for (const name of result.added) {
        const declaration = process.platform === "win32" ? `${name} (empty)` : `export ${name}=""`;
        console.log(`  ${C.cyan}${declaration}${C.reset}`);
      }
    }
    if (result.skipped.length > 0) {
      console.log(`  ${C.dim}Already declared (not changed): ${result.skipped.join(", ")}${C.reset}`);
    }
    const reload = process.platform === "win32" ? "restart the terminal to reload user environment variables" : "source ~/.zshrc";
    console.log(`  ${C.dim}Set the values and reload the environment: ${reload}${C.reset}`);
  }
  console.log(`\n${C.dim}Next step: ${C.reset}opencode service restart${C.dim} — the daemon resolves {env:...} at startup${C.reset}`);
  // Reload the config so removed overrides disappear from the report.
  const fresh = readConfig(cfg.path, cfg.providerId, cfg.profile.name);
  printKeys((fresh.data.providers as Record<string, ProviderShape>)[fresh.providerId], fresh.providerId);
  return "applied";
}

interface FixPlan {
  /** Model IDs to fix (nvidia) or variable names to declare (empty). */
  actions: string[];
  /** Explanatory preview lines. */
  lines: string[];
  /** Reason automatic changes are blocked. */
  blocked: string;
}

/** nvidia mode: remove pending model overrides so models use the provider key. */
function planDefaultKey(
  pending: string[],
  models: ProviderShape["models"],
  providerRaw: string,
  providerId: string
): FixPlan {
  const lines: string[] = [];
  const actions: string[] = [];
  const providerOk = keyResolves(providerRaw ?? "");
  const providerName = envNameOf(providerRaw ?? "");
  const width = Math.max(...pending.map((id) => id.length), 8);
  // Aggregate identical block reasons instead of repeating them per model.
  const blocked = new Map<string, number>();

  for (const id of pending) {
    const raw = models?.[id]?.settings?.apiKey ?? "";
    if (!providerOk) {
      // Removing an override cannot help while the provider key is unresolved.
      const reason = `provider key (${providerId}) ${providerName ? `{env:${providerName}} ` : ""}is also unresolved; use ${C.cyan}--fix-keys empty${C.reset}`;
      blocked.set(reason, (blocked.get(reason) ?? 0) + 1);
      continue;
    }
    // A pending override only gets in the way when the provider key works.
    const name = envNameOf(raw);
    const from = name ? `remove {env:${name}}` : "remove empty settings.apiKey";
    actions.push(id);
    lines.push(
      `  ${C.yellow}-${C.reset} ${id.padEnd(width)} ${C.dim}${from} →${C.reset} provider key ${C.cyan}${providerName ?? "(literal in config)"}${C.reset}`
    );
  }
  const blockedNote = [...blocked.entries()]
    .map(([reason, n]) => `${n} model(s): ${reason}`)
    .join("\n  ");
  return { actions, lines, blocked: blockedNote };
}

/** empty mode: declare empty user environment variables for missing names. */
function planEmptyDeclarations(
  pending: string[],
  models: ProviderShape["models"],
  providerRaw: string
): FixPlan {
  const names = new Set<string>();
  for (const id of pending) {
    const name = envNameOf(models?.[id]?.settings?.apiKey ?? "");
    if (name) names.add(name);
  }
  const providerName = envNameOf(providerRaw ?? "");
  if (providerName && !keyResolves(providerRaw ?? "")) names.add(providerName);

  const planned = planEmptyKeys([...names]);
  const lines = planned.map((p) => {
    const label = p.name === providerName ? `${p.name} ${C.dim}(provider)${C.reset}` : p.name;
    const what =
      p.action === "declare"
        ? `${C.cyan}${process.platform === "win32" ? `${p.name} (empty in the Windows user environment)` : `export ${p.name}=""`}${C.reset}`
        : p.action === "already-empty"
          ? `${C.dim}already declared empty; set its value${C.reset}`
          : `${C.dim}already has a value${C.reset}`;
    return `  ${C.yellow}~${C.reset} ${label} ${C.dim}→${C.reset} ${what}`;
  });
  const actions = planned.filter((p) => p.action === "declare").map((p) => p.name);

  // Models without an environment reference require the other repair mode.
  const noName = pending.filter((id) => !envNameOf(models?.[id]?.settings?.apiKey ?? ""));
  const noNameNote = noName.length
    ? `${noName.length} model(s) have no environment variable to declare (${noName.join(", ")}); use ${C.cyan}--fix-keys nvidia${C.reset}`
    : "";
  const blocked =
    actions.length === 0
      ? `All key variables are already declared in the user environment; set their values.${noNameNote ? `\n  ${noNameNote}` : ""}`
      : noNameNote;
  return { actions, lines, blocked };
}

/** Show key names, states, and variables declared in the user environment. */
function printKeys(provider: ProviderShape | undefined, providerId: string): void {
  const entries = keyEntries(provider, providerId);
  console.log("");
  for (const line of formatKeyReport(entries, userEnvKeyNames(entryNames(entries)))) console.log(line);
}