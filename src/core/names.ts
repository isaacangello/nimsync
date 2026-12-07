// Sync managed model display names: add the " ·NIM" marker without overriding
// manual renames.
//
// For each model present in both managed.json and the config:
//   - Name already has the marker → do nothing.
//   - Name matches the stored base name → add the marker.
//   - Name differs from the stored base name → preserve the manual rename.
//
// Use one write, one backup, validation, and automatic rollback.

import { applyNameRenames, configuredNames, type OpencodeConfig } from "./config";
import { addMarker, allManaged, hasMarker, seedManaged } from "./managed";

export interface NameSyncResult {
  renamed: Array<{ id: string; name: string }>;
  manual: string[]; // Manually renamed; nimsync did not change these.
  backup?: string;
}

/**
 * Seed provenance for configured models not yet in managed.json (v0.3.0
 * migration). Return the number of entries added.
 */
export function seedFromConfigured(cfg: OpencodeConfig): number {
  const names = configuredNames(cfg);
  const seed: Record<string, string> = {};
  for (const [id, name] of Object.entries(names)) {
    if (hasMarker(name, cfg.profile)) continue; // Already marked and likely registered.
    seed[id] = name;
  }
  return seedManaged(seed, cfg.profile); // Existing entries are not overwritten.
}

export function syncNameMarkers(cfg: OpencodeConfig): NameSyncResult | null {
  const names = configuredNames(cfg);
  const renames: Array<{ id: string; name: string }> = [];
  const manual: string[] = [];

  for (const [id, entry] of allManaged(cfg.profile)) {
    const cur = names[id];
    if (cur == null) continue; // Registered but not configured; nothing to mark.
    if (hasMarker(cur, cfg.profile)) continue; // Already marked.
    // entry.name is the base name at registration; preserve any manual rename
    // or removal of the marker.
    if (entry.name && cur !== entry.name) {
      manual.push(id);
      continue;
    }
    renames.push({ id, name: addMarker(cur, cfg.profile) });
  }
  if (renames.length === 0) return { renamed: [], manual, backup: undefined };

  const res = applyNameRenames(cfg.path, cfg, renames);
  // entry.name remains the base name after adding a marker.
  return { renamed: renames, manual, backup: res?.backup };
}
