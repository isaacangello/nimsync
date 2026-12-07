// Provenance: models added or managed by nimsync.
//
// State in XDG_STATE_HOME/nimsync/managed.json (or ~/.local/state) — not in
// opencode.jsonc or the cache. Legacy NVIDIA entries remain unprefixed; AIHubMix
// uses "aihubmix:<model-id>" to avoid collisions between providers.
//
// Each entry stores the base name without a marker. Manual renames are respected.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { version as VERSION } from "../../package.json";
import { NVIDIA_PROFILE, customProfileFromDef, type CustomProfileDef, type ProviderProfile } from "./profile";
import { normKey } from "./normalize";
import { managedFilePath, nimsyncStateDir, profilesFilePath } from "./paths";

/** Legacy NVIDIA marker; new code should use cfg.profile.marker. */
export const NAME_MARKER = NVIDIA_PROFILE.marker;

export interface ManagedEntry {
  /** Base display name, without the marker. */
  name: string;
  /** ISO timestamp when added or migrated. */
  addedAt: string;
  /** nimsync version that wrote the entry. */
  version: string;
  /** How the model became managed. */
  via: "add" | "migration";
}

type ManagedMap = Record<string, ManagedEntry>;

function load(): ManagedMap {
  try {
    return JSON.parse(readFileSync(managedFilePath(), "utf8")) as ManagedMap;
  } catch {
    return {};
  }
}

function save(map: ManagedMap): void {
  try {
    mkdirSync(nimsyncStateDir(), { recursive: true });
    writeFileSync(managedFilePath(), JSON.stringify(map, null, 1));
  } catch {
    // Best effort: provenance should never break the main command.
  }
}

/**
 * Scope provenance by profile:
 * - null (legacy NVIDIA): the key is the model ID
 * - built-ins: "<name>:<id>" (e.g. "aihubmix:gpt-4o-mini")
 * - custom: "custom:<provider-id>:<id>" so separate gateways cannot collide.
 */
function managedPrefix(profile: ProviderProfile): string | null {
  if (profile.name === "nvidia") return null;
  if (profile.name === "custom") return `custom:${profile.providerId}:`;
  return `${profile.name}:`;
}

function managedKey(id: string, profile: ProviderProfile): string {
  const prefix = managedPrefix(profile);
  return prefix ? `${prefix}${id}` : id;
}

export function isManaged(id: string, profile: ProviderProfile = NVIDIA_PROFILE): boolean {
  return Boolean(load()[managedKey(id, profile)]);
}

export function managedEntry(id: string, profile: ProviderProfile = NVIDIA_PROFILE): ManagedEntry | undefined {
  return load()[managedKey(id, profile)];
}

/** Return profile entries with the namespace removed from each model ID. */
export function allManaged(profile: ProviderProfile = NVIDIA_PROFILE): Array<[string, ManagedEntry]> {
  const prefix = managedPrefix(profile);
  const entries = Object.entries(load());
  if (prefix === null) {
    // Legacy NVIDIA entries have no "name:" prefix.
    return entries
      .filter(([id]) => !/^[a-z0-9]+:/i.test(id))
      .map(([id, entry]): [string, ManagedEntry] => [id, entry])
      .sort(([a], [b]) => a.localeCompare(b));
  }
  return entries
    .filter(([id]) => id.startsWith(prefix))
    .map(([id, entry]): [string, ManagedEntry] => [id.slice(prefix.length), entry])
    .sort(([a], [b]) => a.localeCompare(b));
}

/**
 * Return normalized managed IDs (k3_1-pro ≡ k3.1-pro), matching diff logic so
 * the same model is not reported as managed in one command and manual in another.
 */
export function managedIdSet(profile: ProviderProfile = NVIDIA_PROFILE): Set<string> {
  return new Set(allManaged(profile).map(([id]) => normKey(id)));
}

/** Map normalized IDs to their provenance entry and base display name. */
export function managedByNormKey(
  profile: ProviderProfile = NVIDIA_PROFILE
): Map<string, { id: string; entry: ManagedEntry }> {
  const out = new Map<string, { id: string; entry: ManagedEntry }>();
  for (const [id, entry] of allManaged(profile)) out.set(normKey(id), { id, entry });
  return out;
}

/** Record or update provenance for a managed model. */
export function recordManaged(
  id: string,
  name: string,
  via: ManagedEntry["via"] = "add",
  profile: ProviderProfile = NVIDIA_PROFILE
): void {
  const m = load();
  const key = managedKey(id, profile);
  const prev = m[key];
  m[key] = {
    name,
    addedAt: prev?.addedAt ?? new Date().toISOString(),
    version: VERSION,
    via: prev?.via ?? via,
  };
  save(m);
}

export function unrecordManaged(id: string, profile: ProviderProfile = NVIDIA_PROFILE): void {
  const m = load();
  const key = managedKey(id, profile);
  if (key in m) {
    delete m[key];
    save(m);
  }
}

/**
 * Clear every entry for a profile (used by provider uninstall).
 * Entries belonging to other providers are preserved.
 */
export function clearManaged(profile: ProviderProfile = NVIDIA_PROFILE): number {
  const m = load();
  const prefix = managedPrefix(profile);
  let n = 0;
  for (const key of Object.keys(m)) {
    const belongs = prefix === null ? !/^[a-z0-9]+:/i.test(key) : key.startsWith(prefix);
    if (!belongs) continue;
    delete m[key];
    n++;
  }
  if (n > 0) save(m);
  return n;
}

/** Seed entries without overwriting existing provenance. */
export function seedManaged(names: Record<string, string>, profile: ProviderProfile = NVIDIA_PROFILE): number {
  const m = load();
  let n = 0;
  for (const [id, name] of Object.entries(names)) {
    const key = managedKey(id, profile);
    if (m[key]) continue;
    m[key] = { name, addedAt: new Date().toISOString(), version: VERSION, via: "migration" };
    n++;
  }
  if (n > 0) save(m);
  return n;
}

export function hasMarker(name: string, profile: ProviderProfile = NVIDIA_PROFILE): boolean {
  return name.endsWith(profile.marker);
}

/** Append the profile marker to a name; safe to call repeatedly. */
export function addMarker(name: string, profile: ProviderProfile = NVIDIA_PROFILE): string {
  return hasMarker(name, profile) ? name : `${name}${profile.marker}`;
}

// ---------- custom profiles ----------

type CustomProfiles = Record<string, CustomProfileDef>;

function loadProfiles(): CustomProfiles {
  try {
    return JSON.parse(readFileSync(profilesFilePath(), "utf8")) as CustomProfiles;
  } catch {
    return {};
  }
}

function saveProfiles(map: CustomProfiles): void {
  try {
    mkdirSync(nimsyncStateDir(), { recursive: true });
    writeFileSync(profilesFilePath(), JSON.stringify(map, null, 1));
  } catch {
    // Best effort.
  }
}

export function saveCustomProfile(def: CustomProfileDef): void {
  const map = loadProfiles();
  map[def.providerId] = def;
  saveProfiles(map);
}

export function removeCustomProfile(providerId: string): void {
  const map = loadProfiles();
  if (providerId in map) {
    delete map[providerId];
    saveProfiles(map);
  }
}

/** Return persisted custom profiles as ready-to-use ProviderProfile objects. */
export function allCustomProfiles(): ProviderProfile[] {
  return Object.values(loadProfiles()).map(customProfileFromDef);
}
