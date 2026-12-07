// Shared nimsync types.

/** Model entry from the models.dev catalog (https://models.dev/api.json). */
export interface ModelsDevModel {
  id: string;
  name?: string;
  family?: string;
  attachment?: boolean;
  reasoning?: boolean;
  reasoning_options?: Array<{ type: string; values: string[] }>;
  tool_call?: boolean;
  structured_output?: boolean;
  temperature?: boolean;
  modalities?: { input?: string[]; output?: string[] };
  limit?: { context?: number; output?: number };
  cost?: { input?: number; output?: number };
  status?: string; // "active" | "beta" | "alpha" | "deprecated" | ...
  release_date?: string;
  last_updated?: string;
  description?: string;
  canonical_model_id?: string;
  [k: string]: unknown;
}

/** Model card extracted from build.nvidia.com HTML. */
export interface SiteModel {
  publisher: string;
  slug: string; // URL slug, e.g. "glm-5-3-flash".
  url: string;  // https://build.nvidia.com/<publisher>/<slug>
  name?: string;
  description?: string;          // Card description, useful for identifying chat models.
  freeEndpoint?: boolean;        // "Free Endpoint" badge; nominally trial eligible.
  downloadable?: boolean;        // "Downloadable" badge (NIM container).
  deprecationDays?: number;      // "Deprecation in Nd" badge.
}

/** Primary source of information for a report row. */
export type Origin = "site+md" | "site" | "md" | "account" | "site-only";

/** Route status, determined by probes when appropriate. */
export type RowStatus =
  | "new-ready"      // New, probed active, and ready to configure.
  | "alive"          // Configured and active.
  | "deprecating"    // Active deprecation notice or sunset.
  | "dead"           // Probe confirmed unavailable; classification is provider-specific.
  | "paid"           // Active but balance-blocked; never classify as dead.
  | "inconclusive"   // Probe inconclusive (queue/network); never act automatically.
  | "notfree"        // No Free Endpoint or outside the free whitelist.
  | "unverified"     // Not probed, e.g. only listed on models.dev.
  | "nonchat";       // No tool_call/reasoning (embedding, rerank, vision, etc.).

export interface ModelRow {
  id: string;                 // Best-known ID (confirmed API ID or slug).
  apiId?: string;             // Probed API ID when it differs from id.
  name?: string;
  origin: Origin;
  configured: boolean;
  status: RowStatus;
  freeEndpoint?: boolean;
  /** Paid route included by explicit choice (--include-paid or TUI toggle p). */
  paidModel?: boolean;
  deprecationDays?: number;
  deprecationSource?: "site" | "modelsdev";
  description?: string;
  meta?: ModelsDevModel;
  url?: string;
  note?: string;
}

/** Four report sections ordered by source confidence. */
export interface Report {
  freeEndpoint: ModelRow[];   // 1) Site · Free Endpoint (probed).
  noFreeEndpoint: ModelRow[]; // 2) Site · no Free Endpoint (containers).
  modelsdevOnly: ModelRow[];  // 3) Cataloged without a site card.
  rest: ModelRow[];           // 4) In account, without chat metadata.
  stats: { probes: number; accountCount: number; metaCount: number; siteCount: number };
}

/** Actions derived from a report. */
export function addableRows(report: Report): ModelRow[] {
  return report.freeEndpoint.filter((r) => r.status === "new-ready");
}
export function removableRows(report: Report): ModelRow[] {
  return report.freeEndpoint.filter((r) => r.status === "dead" && r.configured);
}
export function deprecatingConfigured(report: Report): ModelRow[] {
  return report.freeEndpoint.filter((r) => r.status === "deprecating" && r.configured);
}

export interface PlannedChange {
  action: "add" | "remove";
  id: string;
  modelDef?: unknown;
  credEnv?: string;
  reason: string;
}

export interface CliOptions {
  config?: string;
  provider?: string;
  profile?: import("./core/profile").ProfileName;
  refresh?: boolean;
  yes?: boolean;
  all?: boolean;
  dryRun?: boolean;
  json?: boolean;
  timeoutMs?: number;
  restart?: boolean;
  noProbe?: boolean;
  /** Include paid models/routes as candidates (opt-in only). */
  includePaid?: boolean;
  /** Provider endpoint for init --profile custom. */
  baseUrl?: string;
  /** API key environment variable for init --profile custom. */
  keyEnv?: string;
  /** Display marker for init --profile custom (defaults to the provider ID). */
  marker?: string;
  /** Model IDs to add/remove manually. */
  modelIds?: string[];
  /** Backup ID (timestamp) or file path. */
  backup?: string;
  /** Restore the latest backup. */
  latest?: boolean;
  /** List backups without restoring. */
  listOnly?: boolean;
  /** Allow refresh-meta to reduce limits; by default it only increases them. */
  allowLower?: boolean;
  /**
   * doctor --fix-keys repairs models with unresolved keys.
   *   "nvidia" → use the provider key by removing the model override
   *   "empty"  → declare missing user environment variables as empty
   */
  fixKeys?: "nvidia" | "empty";
  includeSecrets?: boolean;
}
