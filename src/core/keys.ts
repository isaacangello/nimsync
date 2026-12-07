// Key diagnostics and repair (`doctor --fix-keys`).
//
// Configs can override the provider key per model with
// (`settings.apiKey: "{env:NVIDIA_KEY_X}"`). This module reports and repairs
// missing or empty variables in the process or persistent user environment:
//
//   envNameOf / keyState / keyResolves → state of each referenced key
//   keyEntries                         → provider keys and per-model overrides
//   planEmptyKeys / declareEmptyKeys   → plan and declare empty user variables
//   formatKeyReport                    → show key names with masked values
//
// Never print key values; show names only.

import { persistUserEnv, resolvePlaceholder, userEnvLocation, userEnvNames, userEnvValue } from "./env";
import { allCustomProfiles } from "./managed";
import { allProfiles } from "./profile";
import { C } from "./context";

/** State of an environment variable referenced by the config. */
export type KeyState = "resolved" | "empty" | "missing";

export interface KeyEntry {
  /** "provider" = providers.<id> key · "model" = per-model override. */
  scope: "provider" | "model";
  /** Model ID; empty when scope is "provider". */
  id: string;
  /** Raw config expression: "{env:NAME}" or a literal. */
  raw: string;
  /** Environment variable name for a placeholder; undefined for a literal. */
  name?: string;
  /** Undefined for a literal value already present in the config. */
  state?: KeyState;
}

/** Provider fields used by key diagnostics. */
export interface ProviderShape {
  settings?: Record<string, unknown>;
  models?: Record<string, { settings?: Record<string, string> }>;
}

/** Return the variable name in `{env:NAME}`, or undefined for a literal. */
export function envNameOf(raw: string): string | undefined {
  const m = raw.match(/^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/);
  return m ? m[1] : undefined;
}

/**
 * Environment state: "resolved", "empty" (declared without a value), or "missing".
 */
export function keyState(name: string): KeyState {
  const value = userEnvValue(name);
  if (value !== undefined && value.trim()) return "resolved";
  if (value !== undefined || process.env[name] !== undefined) return "empty";
  return "missing";
}

/** Return true when the expression resolves to a non-empty literal or environment value. */
export function keyResolves(raw: string): boolean {
  const name = envNameOf(raw);
  if (!name) return raw.trim().length > 0;
  return keyState(name) === "resolved";
}

function entryOf(scope: KeyEntry["scope"], id: string, raw: string): KeyEntry {
  const name = envNameOf(raw);
  return { scope, id, raw, name, state: name ? keyState(name) : undefined };
}

/** Return the provider key and any per-model key overrides. */
export function keyEntries(provider: ProviderShape | undefined, providerId: string): KeyEntry[] {
  const out: KeyEntry[] = [];
  const providerRaw = typeof provider?.settings?.apiKey === "string" ? provider.settings.apiKey : "";
  out.push(entryOf("provider", providerId, providerRaw));
  for (const [id, def] of Object.entries(provider?.models ?? {})) {
    if (!def?.settings?.apiKey) continue; // No override; inherit the provider key.
    out.push(entryOf("model", id, def.settings.apiKey));
  }
  return out;
}

/** Resolve a key entry, or return undefined when unavailable. */
export function resolvedValue(entry: KeyEntry): string | undefined {
  if (!entry.raw.trim()) return undefined;
  return resolvePlaceholder(entry.raw);
}

/** Mask a credential without displaying the entire value. */
export function maskSecret(value: string): string {
  if (value.length <= 8) return "·".repeat(value.length);
  return `${value.slice(0, 6)}…${value.slice(-4)}`;
}

/**
 * Return known user environment variable names (built-in/custom profile keys,
 * dedicated prefixes, and names referenced by the config). Never return values.
 */
export function userEnvKeyNames(extra: string[] = []): string[] {
  const profiles = [...allProfiles(), ...allCustomProfiles()];
  const known = new Set(profiles.flatMap((p) => p.envKeys));
  const prefixes = profiles.map((p) => p.dedicatedKeyPrefix);
  const names = new Set(userEnvNames().filter((n) => known.has(n) || prefixes.some((p) => n.startsWith(p))));
  for (const n of extra) names.add(n);
  return [...names].sort();
}

export interface EmptyKeyPlan {
  name: string;
  action: "declare" | "already-empty" | "already-set";
}

/** Describe the action `--fix-keys empty` would take for each name. */
export function planEmptyKeys(names: string[]): EmptyKeyPlan[] {
  return names.map((name) => {
    const state = keyState(name);
    return { name, action: state === "missing" ? "declare" : state === "empty" ? "already-empty" : "already-set" };
  });
}

export interface UserEnvDeclareResult {
  path: string;
  added: string[];
  skipped: string[];
}

/**
 * Declare empty user environment variables for missing names.
 * Idempotent: existing variables are not overwritten.
 */
export function declareEmptyKeys(names: string[]): UserEnvDeclareResult {
  const path = userEnvLocation();
  const plan = planEmptyKeys(names);
  const added = plan.filter((p) => p.action === "declare").map((p) => p.name);
  const skipped = plan.filter((p) => p.action !== "declare").map((p) => p.name);
  if (added.length === 0) return { path, added, skipped };

  persistUserEnv(Object.fromEntries(added.map((name) => [name, ""])));
  return { path, added, skipped };
}

const STATE_LABEL: Record<KeyState, string> = {
  resolved: "resolved",
  empty: "empty",
  missing: "missing",
};

const STATE_COLOR: Record<KeyState, string> = {
  resolved: C.green,
  empty: C.yellow,
  missing: C.red,
};

const MARK: Record<KeyState, string> = { resolved: "✓", empty: "~", missing: "✗" };

/**
 * Format referenced keys with their state and known user environment variable names.
 */
export function formatKeyReport(entries: KeyEntry[], environmentNames: string[]): string[] {
  const out: string[] = [];
  const rows = entries.map((e) => ({
    label: e.scope === "provider" ? `provider (${e.id})` : e.id,
    raw: e.raw || "(no settings.apiKey)",
    name: e.name,
    state: e.state,
  }));
  const width = Math.max(...rows.map((r) => r.label.length), 8);
  out.push(`${C.bold}Keys${C.reset} (state · name · masked value)`);
  for (const r of rows) {
    if (r.state) {
      const state = r.state!;
      const value = state === "resolved" ? ` ${C.dim}${maskSecret(resolvePlaceholder(r.raw) ?? "")}${C.reset}` : "";
      out.push(
        `  ${r.label.padEnd(width)}  ${STATE_COLOR[state]}${MARK[state]} ${STATE_LABEL[state].padEnd(9)}${C.reset} ${C.cyan}${r.name}${C.reset}${value}`
      );
    } else {
      // Literal value is already in the config and does not use an environment variable.
      out.push(`  ${r.label.padEnd(width)}  ${C.dim}· literal in config${C.reset}`);
    }
  }
  if (environmentNames.length > 0) {
    out.push(`${C.dim}  Names in ${userEnvLocation()}:${C.reset}`);
    for (const n of environmentNames) out.push(`    ${C.dim}· ${n}${C.reset}`);
  } else {
    out.push(`  ${C.dim}No known key names in ${userEnvLocation()}${C.reset}`);
  }
  return out;
}