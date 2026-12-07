// Surgical OpenCode JSONC editing:
// - Parse comments and trailing commas with jsonc-parser.
// - Use modify/applyEdits to preserve unrelated file content byte for byte.
// - Back up before writing; validate and roll back automatically on failure.

import { applyEdits, modify, parse, type FormattingOptions } from "jsonc-parser";
import { copyFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { defaultConfigPath } from "./paths";
import { addMarker, recordManaged, unrecordManaged } from "./managed";
import { NVIDIA_PROFILE, type ProfileName, type ProviderProfile } from "./profile";
import { resolveProfile } from "./resolve";

export interface OpencodeConfig {
  path: string;
  text: string;
  data: Record<string, unknown>;
  providerId: string;
  providerBaseURL: string | undefined; // Raw expression, e.g. "{env:NVIDIA_API_URL1}".
  profile: ProviderProfile;
  warnings: string[];
}

export { defaultConfigPath };

const FORMATTING: FormattingOptions = { insertSpaces: true, tabSize: 2, eol: "\n" };

/** Find a profile's provider by preferred ID, conventional ID, or baseURL. */
function findProvider(
  data: Record<string, unknown>,
  preferredId: string | undefined,
  profile: ProviderProfile
): { id: string; baseURL: string | undefined } | null {
  const providers = data.providers as Record<string, { settings?: Record<string, unknown> }> | undefined;
  if (!providers) return null;
  const candidates = [preferredId, profile.providerId].filter((x): x is string => Boolean(x));
  for (const id of candidates) {
    if (providers[id]) {
      return { id, baseURL: providers[id].settings?.baseURL as string | undefined };
    }
  }
  for (const [id, p] of Object.entries(providers)) {
    const baseURL = p?.settings?.baseURL;
    // Match literal URLs and placeholders such as {env:NVIDIA_API_URL1}.
    if (typeof baseURL === "string" && profile.providerUrlPattern.test(baseURL)) {
      return { id, baseURL };
    }
  }
  return null;
}

export function readConfig(
  path: string,
  preferredProviderId?: string,
  profileName?: ProfileName
): OpencodeConfig {
  const text = readFileSync(path, "utf8");
  const data = parse(text) as Record<string, unknown>;
  if (!data || typeof data !== "object") {
    throw new Error(`Could not parse ${path} as JSONC.`);
  }
  const profile = resolveProfile(preferredProviderId, profileName);
  const warnings: string[] = [];
  const provider = findProvider(data, preferredProviderId, profile);
  if (!provider) {
    throw new Error(
      `No ${profile.label} provider found in ${path} (looked for ID "${preferredProviderId ?? profile.providerId}" or a matching baseURL).`
    );
  }
  const providers = data.providers as Record<string, unknown>;
  const hasModels = Boolean((providers[provider.id] as { models?: unknown })?.models);
  if (!hasModels) warnings.push(`Provider "${provider.id}" does not have a "models" map yet.`);
  return { path, text, data, providerId: provider.id, providerBaseURL: provider.baseURL, profile, warnings };
}

export function configuredModels(cfg: OpencodeConfig): string[] {
  const providers = cfg.data.providers as Record<string, { models?: Record<string, unknown> }>;
  const models = providers?.[cfg.providerId]?.models ?? {};
  return Object.keys(models).sort();
}

export function makeBackup(path: string): string {
  const ts = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14); // 20261111094801
  const backup = `${path}.bak-nimsync-${ts}`;
  copyFileSync(path, backup);
  return backup;
}

export interface AddSpec {
  id: string;
  name?: string;
  context?: number;
  output?: number;
  variants?: string[];
  credEnv?: string; // When set, add a per-model settings.apiKey reference.
  paid?: boolean; // Informational opt-in marker for paid routes.
}

export function buildModelDef(
  spec: AddSpec,
  providerBaseURL: string | undefined,
  profile: ProviderProfile = NVIDIA_PROFILE
): Record<string, unknown> {
  const def: Record<string, unknown> = {
    modelID: spec.id,
    name: addMarker(spec.name ?? spec.id, profile), // Mark nimsync-managed models in /models.
  };
  if (spec.credEnv) {
    const settings: Record<string, string> = { apiKey: `{env:${spec.credEnv}}` };
    if (providerBaseURL) settings.baseURL = providerBaseURL; // Preserve any {env:...} expression.
    def.settings = settings;
  }
  if (spec.context || spec.output) {
    def.limit = {
      ...(spec.context ? { context: spec.context } : {}),
      ...(spec.output ? { output: spec.output } : {}),
    };
  }
  if (spec.variants?.length) {
    def.variants = spec.variants.map((v) => ({ id: v, body: { reasoning_effort: v } }));
  }
  return def;
}

export interface WriteResult {
  backup: string;
  added: string[];
  removed: string[];
}

/**
 * Apply model additions/removals to a provider's models map.
 * Validate the result and restore the backup if validation fails.
 */
export function applyConfigEdits(
  path: string,
  cfg: OpencodeConfig,
  adds: AddSpec[],
  removes: string[]
): WriteResult {
  if (adds.length === 0 && removes.length === 0) {
    return { backup: "", added: [], removed: [] };
  }
  const backup = makeBackup(path);
  let text = cfg.text;
  const modelsPath = ["providers", cfg.providerId, "models"];

  for (const id of removes) {
    const edits = modify(text, [...modelsPath, id], undefined, { formattingOptions: FORMATTING });
    text = applyEdits(text, edits);
  }
  for (const spec of adds) {
    const def = buildModelDef(spec, cfg.providerBaseURL, cfg.profile);
    const edits = modify(text, [...modelsPath, spec.id], def, { formattingOptions: FORMATTING });
    text = applyEdits(text, edits);
  }

  // Validate that the JSONC parses and reflects the requested changes.
  const after = parse(text) as Record<string, unknown> | undefined;
  const modelsAfter = (after?.providers as Record<string, { models?: Record<string, unknown> }>)?.[
    cfg.providerId
  ]?.models as Record<string, unknown> | undefined;
  const problems: string[] = [];
  if (!after || !modelsAfter) {
    problems.push("Resulting JSONC did not parse.");
  } else {
    for (const a of adds) if (!(a.id in modelsAfter)) problems.push(`${a.id} was not added.`);
    for (const r of removes) if (r in modelsAfter) problems.push(`${r} was not removed.`);
  }
  if (problems.length > 0) {
    // Restore the backup in place.
    renameSync(backup, path);
    throw new Error(`Validation failed (${problems.join("; ")}); config restored from backup.`);
  }
  writeFileSync(path, text);
  // Update provenance only after the config write has been validated.
  // entry.name stores the base name; display adds the provider marker.
  for (const spec of adds) recordManaged(spec.id, spec.name ?? spec.id, "add", cfg.profile);
  for (const r of removes) unrecordManaged(r, cfg.profile);
  return { backup, added: adds.map((a) => a.id), removed: removes };
}

function initialProviderDef(profile: ProviderProfile): Record<string, unknown> {
  return {
    name: profile.initialLabel,
    package: profile.configPackage,
    settings: {
      apiKey: `{env:${profile.initApiKeyEnv}}`,
      ...(profile.configBaseURL ? { baseURL: profile.baseURL } : {}),
      headerTimeout: 600000,
    },
    models: {},
  };
}

/** Preview provider initialization without writing; null means it already exists. */
export function previewProviderInit(
  path: string,
  profile: ProviderProfile,
  providerId = profile.providerId
): string | null {
  const text = readFileSync(path, "utf8");
  const data = parse(text) as Record<string, unknown> | undefined;
  if (!data || typeof data !== "object") throw new Error(`Could not parse ${path} as JSONC.`);
  const providers = data.providers as Record<string, unknown> | undefined;
  if (providers?.[providerId]) return null;
  return applyEdits(
    text,
    modify(text, ["providers", providerId], initialProviderDef(profile), { formattingOptions: FORMATTING })
  );
}

/** Create only the provider block; never modify an existing provider. */
export function initProvider(
  path: string,
  profile: ProviderProfile,
  providerId = profile.providerId
): { backup: string } | null {
  const text = previewProviderInit(path, profile, providerId);
  if (text === null) return null;
  const backup = makeBackup(path);
  const after = parse(text) as Record<string, unknown> | undefined;
  const created = (after?.providers as Record<string, {
    package?: string;
    settings?: Record<string, unknown>;
    models?: Record<string, unknown>;
  }> | undefined)?.[providerId];
  const problems: string[] = [];
  if (!created) problems.push("Provider was not added.");
  else {
    if (created.package !== profile.configPackage) problems.push("Incorrect package.");
    if (created.settings?.apiKey !== `{env:${profile.initApiKeyEnv}}`) problems.push("Incorrect apiKey reference.");
    if (profile.configBaseURL && created.settings?.baseURL !== profile.baseURL) problems.push("Incorrect baseURL.");
    if (!profile.configBaseURL && created.settings?.baseURL != null) problems.push("baseURL should not be present.");
    if (!created.models || Object.keys(created.models).length !== 0) problems.push("Initial models map is not empty.");
  }
  if (problems.length > 0) {
    renameSync(backup, path);
    throw new Error(`Init validation failed (${problems.join("; ")}); config restored from backup.`);
  }
  writeFileSync(path, text);
  return { backup };
}

/** Map model IDs to their current display names for a provider. */
export function configuredNames(cfg: OpencodeConfig): Record<string, string> {
  const providers = cfg.data.providers as Record<string, { models?: Record<string, { name?: string }> }>;
  const models = providers?.[cfg.providerId]?.models ?? {};
  const out: Record<string, string> = {};
  for (const [id, m] of Object.entries(models)) out[id] = m?.name ?? id;
  return out;
}

export interface RenameResult {
  backup: string;
  renamed: Array<{ id: string; name: string }>;
}

/**
 * Rename existing models in one write with a backup and per-value validation.
 * Automatically roll back if validation fails.
 */
export function applyNameRenames(
  path: string,
  cfg: OpencodeConfig,
  renames: Array<{ id: string; name: string }>
): RenameResult | null {
  if (renames.length === 0) return null;
  const backup = makeBackup(path);
  let text = cfg.text;
  const modelsPath = ["providers", cfg.providerId, "models"];
  for (const r of renames) {
    const edits = modify(text, [...modelsPath, r.id, "name"], r.name, { formattingOptions: FORMATTING });
    text = applyEdits(text, edits);
  }
  // Validate the JSONC and check every requested name.
  const after = parse(text) as Record<string, unknown> | undefined;
  const modelsAfter = (after?.providers as Record<string, { models?: Record<string, { name?: string }> }>)?.[
    cfg.providerId
  ]?.models as Record<string, { name?: string }> | undefined;
  const problems: string[] = [];
  if (!after || !modelsAfter) {
    problems.push("Resulting JSONC did not parse.");
  } else {
    for (const r of renames) if (modelsAfter[r.id]?.name !== r.name) problems.push(`${r.id} was not renamed.`);
  }
  if (problems.length > 0) {
    renameSync(backup, path);
    throw new Error(`Rename validation failed (${problems.join("; ")}); config restored from backup.`);
  }
  writeFileSync(path, text);
  return { backup, renamed: renames };
}

/** Apply edits in memory and return the preview text. */
export function previewEdits(cfg: OpencodeConfig, adds: AddSpec[], removes: string[]): string {
  let text = cfg.text;
  const modelsPath = ["providers", cfg.providerId, "models"];
  for (const id of removes) {
    text = applyEdits(text, modify(text, [...modelsPath, id], undefined, { formattingOptions: FORMATTING }));
  }
  for (const spec of adds) {
    const def = buildModelDef(spec, cfg.providerBaseURL, cfg.profile);
    text = applyEdits(text, modify(text, [...modelsPath, spec.id], def, { formattingOptions: FORMATTING }));
  }
  return text;
}

// ---------- metadata refresh ----------

/** Metadata changes for a model already in the config. */
export interface MetaUpdate {
  id: string;
  limit?: { context?: number; output?: number };
  variants?: string[];
}

export interface MetaUpdateResult {
  backup: string;
  updated: string[];
}

/**
 * Apply metadata updates (limit.context/output and variants) to configured
 * models. Never change `name` or `settings`; validate every field and roll back
 * on failure.
 */
export function applyMetaUpdates(
  path: string,
  cfg: OpencodeConfig,
  updates: MetaUpdate[]
): MetaUpdateResult | null {
  if (updates.length === 0) return null;
  const backup = makeBackup(path);
  let text = cfg.text;
  const modelsPath = ["providers", cfg.providerId, "models"];
  for (const u of updates) {
    if (u.limit) {
      const edits = modify(text, [...modelsPath, u.id, "limit"], u.limit, { formattingOptions: FORMATTING });
      text = applyEdits(text, edits);
    }
    if (u.variants) {
      const variants = u.variants.map((v) => ({ id: v, body: { reasoning_effort: v } }));
      const edits = modify(text, [...modelsPath, u.id, "variants"], variants, { formattingOptions: FORMATTING });
      text = applyEdits(text, edits);
    }
  }
  // Validate the JSONC and each field that was changed.
  const after = parse(text) as Record<string, unknown> | undefined;
  const modelsAfter = (after?.providers as Record<string, {
    models?: Record<string, { limit?: { context?: number; output?: number }; variants?: Array<{ id: string }> }>;
  }>)?.[cfg.providerId]?.models;
  const problems: string[] = [];
  if (!after || !modelsAfter) {
    problems.push("Resulting JSONC did not parse.");
  } else {
    for (const u of updates) {
      const m = modelsAfter[u.id];
      if (!m) {
        problems.push(`${u.id} is missing from the config.`);
        continue;
      }
      if (u.limit) {
        if (u.limit.context != null && m.limit?.context !== u.limit.context) {
          problems.push(`${u.id}: limit.context was not updated.`);
        }
        if (u.limit.output != null && m.limit?.output !== u.limit.output) {
          problems.push(`${u.id}: limit.output was not updated.`);
        }
      }
      if (u.variants) {
        const got = (m.variants ?? []).map((v) => v.id).join(",");
        if (got !== u.variants.join(",")) problems.push(`${u.id}: variants were not updated.`);
      }
    }
  }
  if (problems.length > 0) {
    renameSync(backup, path);
    throw new Error(`Metadata validation failed (${problems.join("; ")}); config restored from backup.`);
  }
  writeFileSync(path, text);
  return { backup, updated: updates.map((u) => u.id) };
}

// ---------- API key repair ----------

export interface ApiKeyStripResult {
  backup: string;
  stripped: string[];
}

/**
 * Remove per-model `settings.apiKey` overrides so models use the provider key.
 * Preserve `settings.baseURL` and all other model settings. Back up, validate,
 * and roll back on failure.
 */
export function applyApiKeyStrip(
  path: string,
  cfg: OpencodeConfig,
  modelIds: string[]
): ApiKeyStripResult | null {
  if (modelIds.length === 0) return null;
  const backup = makeBackup(path);
  let text = cfg.text;
  const modelsPath = ["providers", cfg.providerId, "models"];

  for (const id of modelIds) {
    const edits = modify(text, [...modelsPath, id, "settings", "apiKey"], undefined, { formattingOptions: FORMATTING });
    text = applyEdits(text, edits);
  }
  // Remove settings if apiKey was its only field.
  const mid = parse(text) as Record<string, unknown> | undefined;
  const midModels = (
    mid?.providers as
      | Record<string, { models?: Record<string, { settings?: Record<string, unknown> }> }>
      | undefined
  )?.[cfg.providerId]?.models;
  for (const id of modelIds) {
    const settings = midModels?.[id]?.settings;
    if (settings && Object.keys(settings).length === 0) {
      const edits = modify(text, [...modelsPath, id, "settings"], undefined, { formattingOptions: FORMATTING });
      text = applyEdits(text, edits);
    }
  }

  // Validate that each model remains and has no per-model apiKey.
  const after = parse(text) as Record<string, unknown> | undefined;
  const modelsAfter = (
    after?.providers as
      | Record<string, { models?: Record<string, { settings?: Record<string, unknown> }> }>
      | undefined
  )?.[cfg.providerId]?.models as Record<string, { settings?: Record<string, unknown> }> | undefined;
  const problems: string[] = [];
  if (!after || !modelsAfter) {
    problems.push("Resulting JSONC did not parse.");
  } else {
    for (const id of modelIds) {
      const m = modelsAfter[id];
      if (!m) problems.push(`${id} is missing from the config.`);
      else if (m.settings?.apiKey != null) problems.push(`${id}: apiKey was not removed.`);
    }
  }
  if (problems.length > 0) {
    renameSync(backup, path);
    throw new Error(`Key repair validation failed (${problems.join("; ")}); config restored from backup.`);
  }
  writeFileSync(path, text);
  return { backup, stripped: modelIds };
}

// ---------- backup restore ----------

export interface RestoreResult {
  backup: string;
  restoredFrom: string;
  safetyBackup: string;
}

/**
 * Restore a config from a backup after first backing up the current state.
 * Validate both the backup and restored config; restore the original on failure.
 */
export function restoreBackup(path: string, backupPath: string): RestoreResult {
  let backupText: string;
  try {
    backupText = readFileSync(backupPath, "utf8");
  } catch {
    throw new Error(`Could not read backup ${backupPath}.`);
  }
  const parsed = parse(backupText) as Record<string, unknown> | undefined;
  if (!parsed || typeof parsed !== "object") {
    throw new Error(`Invalid backup (not valid JSONC): ${backupPath}`);
  }
  if (!("providers" in parsed)) {
    throw new Error(`Backup has no "providers" field and does not appear to be an OpenCode config: ${backupPath}`);
  }
  // Back up the current state so this restore can be undone.
  const safety = makeBackup(path);
  try {
    writeFileSync(path, backupText);
  } catch (err) {
    throw new Error(`Could not write restored config: ${err instanceof Error ? err.message : String(err)}`);
  }
  // Validate the restored config.
  const after = parse(readFileSync(path, "utf8")) as Record<string, unknown> | undefined;
  if (!after || typeof after !== "object" || !("providers" in after)) {
    renameSync(safety, path); // Roll back to the current state.
    throw new Error("Restored config did not parse; previous state was put back.");
  }
  return { backup: backupPath, restoredFrom: backupPath, safetyBackup: safety };
}

// ---------- provider removal ----------

export interface ProviderRemovalResult {
  backup: string;
  removed: string;
  modelCount: number;
}

/**
 * Remove `providers.<id>` while preserving the rest of the config byte for byte.
 * Back up, validate, and automatically roll back on failure.
 */
export function removeProviderBlock(
  path: string,
  providerId: string
): ProviderRemovalResult | null {
  const text = readFileSync(path, "utf8");
  const data = parse(text) as Record<string, unknown> | undefined;
  if (!data || typeof data !== "object") throw new Error(`Could not parse ${path} as JSONC.`);
  const providers = data.providers as Record<string, { models?: Record<string, unknown> }> | undefined;
  if (!providers?.[providerId]) return null;
  const modelCount = Object.keys(providers[providerId].models ?? {}).length;

  const backup = makeBackup(path);
  const after = applyEdits(
    text,
    modify(text, ["providers", providerId], undefined, { formattingOptions: FORMATTING })
  );
  const parsed = parse(after) as Record<string, unknown> | undefined;
  const remaining = (parsed?.providers as Record<string, unknown> | undefined) ?? {};
  if (!parsed || providerId in remaining) {
    renameSync(backup, path);
    throw new Error(`Removal validation failed (${providerId} is still present); config restored from backup.`);
  }
  writeFileSync(path, after);
  return { backup, removed: providerId, modelCount };
}

export function configDisplayName(path: string): string {
  return basename(path);
}
