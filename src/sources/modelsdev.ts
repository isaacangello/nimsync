// Source 2 (metadata): models.dev, also used by the OpenCode catalog.
// Provides context/output limits, cost, tool_call, reasoning options, and model status.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { nimsyncCacheDir } from "../core/paths";
import type { ModelsDevModel } from "../types";

const API_URL = "https://models.dev/api.json";
const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6h

/** Any models.dev catalog ID (nvidia, aihubmix, google, groq, openrouter, etc.). */
type CatalogId = string;

function cachePath(catalogId: CatalogId): string {
  // Keep the legacy NVIDIA filename; other catalogs get independent caches.
  const suffix = catalogId === "nvidia" ? "" : `-${catalogId}`;
  return join(nimsyncCacheDir(), `modelsdev${suffix}.json`);
}

interface CacheEntry {
  fetchedAt: number;
  models?: Record<string, ModelsDevModel>;
  nvidia?: Record<string, ModelsDevModel>; // Legacy format through 0.3.x.
  aihubmix?: Record<string, ModelsDevModel>;
  [catalogId: string]: unknown; // New catalogs are stored in the "models" field.
}

async function fetchFresh(catalogId: CatalogId): Promise<Record<string, ModelsDevModel>> {
  const res = await fetch(API_URL, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`models.dev -> HTTP ${res.status}`);
  const all = (await res.json()) as Record<string, { models?: Record<string, ModelsDevModel> }>;
  const models = all[catalogId]?.models ?? {};
  // Persist only non-empty results; never cache an empty response.
  if (Object.keys(models).length > 0) {
    try {
      mkdirSync(nimsyncCacheDir(), { recursive: true });
      const entry: CacheEntry = { fetchedAt: Date.now(), models };
      await Bun.write(cachePath(catalogId), JSON.stringify(entry));
    } catch {
      // Best-effort cache write.
    }
  }
  return models;
}

export async function fetchModelsDev(
  refresh = false,
  catalogId: CatalogId = "nvidia"
): Promise<Record<string, ModelsDevModel>> {
  if (!refresh) {
    try {
      const file = Bun.file(cachePath(catalogId));
      const cached = (await file.json()) as CacheEntry;
      const models = (cached.models ?? cached[catalogId]) as Record<string, ModelsDevModel> | undefined;
      if (Date.now() - cached.fetchedAt < CACHE_TTL_MS && models) return models;
    } catch {
      // No usable cache; fetch fresh data.
    }
  }
  return fetchFresh(catalogId);
}

/** A model is suitable for a coding agent when it supports tool calls or reasoning. */
export function isChatModel(m: ModelsDevModel): boolean {
  return Boolean(m.tool_call || m.reasoning);
}
