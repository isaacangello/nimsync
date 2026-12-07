// Resolve site slugs to API IDs by probing variants and caching the result.
//
// Site slugs may use inconsistent separators ("glm-5-3-flash", "kimi-k3_1-pro")
// while API IDs use dots ("glm-5.3-flash"). There is no deterministic mapping:
//   1. Use the canonical models.dev ID when available.
//   2. Otherwise probe slug variants (24-hour verdict cache, one-hour inconclusive cache).

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { normKey } from "../core/normalize";
import { NVIDIA_PROFILE, type ProviderProfile } from "../core/profile";
import { nimsyncCacheDir, slugMapFilePath } from "../core/paths";
import { probeChatModel as probeOpenAICompatible } from "./nim-api";
const TTL_ALIVE = 24 * 60 * 60 * 1000;   // 24h
const TTL_INCONCLUSIVE = 1 * 60 * 60 * 1000; // 1h
const TTL_GONE = 7 * 24 * 60 * 60 * 1000;    // 7d (404/410 is stable).

export type ProbeVerdict = "alive" | "alive-paid" | "alive-quota" | "gone" | "inconclusive";

interface SlugMapEntry {
  apiId: string;
  verdict: ProbeVerdict;
  probedAt: number;
}

type SlugMap = Record<string, SlugMapEntry>; // Key: normKey(slug).

function load(): SlugMap {
  try {
    return JSON.parse(readFileSync(slugMapFilePath(), "utf8")) as SlugMap;
  } catch {
    return {};
  }
}

function save(map: SlugMap): void {
  try {
    mkdirSync(nimsyncCacheDir(), { recursive: true });
    writeFileSync(slugMapFilePath(), JSON.stringify(map, null, 1));
  } catch {
    // Best effort.
  }
}

let cache: SlugMap | null = null;
function map(): SlugMap {
  if (!cache) cache = load();
  return cache;
}

export function clearSlugMap(): void {
  cache = {};
  save({});
}

/** Return candidate API IDs for a slug, in probe order. */
export function idVariants(publisher: string, slug: string): string[] {
  const variants = [`${publisher}/${slug}`];
  if (slug.includes("_")) variants.push(`${publisher}/${slug.replaceAll("_", ".")}`);
  if (slug.includes("-")) variants.push(`${publisher}/${slug.replaceAll("-", ".")}`);
  return [...new Set(variants)];
}

export async function probeChatModel(
  apiKey: string,
  model: string,
  timeoutMs = 20_000,
  profile: ProviderProfile = NVIDIA_PROFILE
): Promise<ProbeVerdict> {
  return probeOpenAICompatible(apiKey, model, timeoutMs, profile.baseURL, profile);
}

export interface ResolveResult {
  apiId?: string;   // Confirmed active API ID.
  verdict: ProbeVerdict;
  probed: boolean;  // False when loaded from cache.
}

/**
 * Resolve a slug: use a cached result when valid, otherwise probe variants
 * sequentially and persist the result.
 */
export async function resolveSlugId(
  publisher: string,
  slug: string,
  apiKey: string,
  opts: { knownId?: string; refresh?: boolean; timeoutMs?: number; profile?: ProviderProfile } = {}
): Promise<ResolveResult> {
  const key = normKey(`${publisher}/${slug}`);
  const m = map();
  const hit = m[key];
  if (!opts.refresh && hit) {
    const ttl =
      hit.verdict === "alive" || hit.verdict === "alive-paid" || hit.verdict === "alive-quota"
        ? TTL_ALIVE
        : hit.verdict === "gone"
          ? TTL_GONE
          : TTL_INCONCLUSIVE;
    if (Date.now() - hit.probedAt < ttl) {
      const available = hit.verdict === "alive" || hit.verdict === "alive-paid" || hit.verdict === "alive-quota";
      return { apiId: available ? hit.apiId : undefined, verdict: hit.verdict, probed: false };
    }
  }
  if (opts.knownId) {
    // Trust a canonical models.dev ID without probing here; configured models
    // are checked in another flow.
    return { apiId: opts.knownId, verdict: "alive", probed: false };
  }
  const variants = idVariants(publisher, slug);
  let verdict: ProbeVerdict = "inconclusive";
  let apiId: string | undefined;
  // Stop on the first active response; 404s are quick.
  for (const v of variants) {
    const r = await probeChatModel(apiKey, v, opts.timeoutMs ?? 20_000, opts.profile);
    if (r === "alive" || r === "alive-paid" || r === "alive-quota") {
      verdict = r;
      apiId = v;
      break;
    }
    if (r === "gone") {
      verdict = "gone";
      apiId = v;
      // Stop after 404: variants derive from the same slug, so the route is absent.
      break;
    }
  }
  m[key] = { apiId: apiId ?? variants[0], verdict, probedAt: Date.now() };
  save(m);
  return {
    apiId: verdict === "alive" || verdict === "alive-paid" || verdict === "alive-quota" ? apiId : undefined,
    verdict,
    probed: true,
  };
}
