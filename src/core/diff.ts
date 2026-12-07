// Core (v2): discovery combines all sources; probes determine route status.
//
// Design notes:
//   - /v1/models is not authoritative: NVIDIA omits active models; AIHubMix lists retired ones.
//   - The site's "Free Endpoint" badge and a "-free" ID can both be misleading.
//   - Probe eligible candidates when account data is not trusted; timeouts and network
//     failures are inconclusive and must never trigger automatic removal.
//   - Always report configured models, including those absent from every source (ghosts).
//   - Paid routes are opt-in: exclude them by default; tag them [$] when requested.

import { normKey } from "./normalize";
import { NVIDIA_PROFILE, type ProviderProfile } from "./profile";
import type { ModelRow, ModelsDevModel, Report, SiteModel } from "../types";
import { probeChatModel, resolveSlugId, type ResolveResult } from "../sources/slugmap";

export interface ReportInputs {
  configured: string[];
  account: string[];
  meta: Record<string, ModelsDevModel>;
  siteCards: SiteModel[];
  apiKey: string;
  profile?: ProviderProfile;
  refresh?: boolean;
  noProbe?: boolean;
  timeoutMs?: number;
  /** Explicitly opt into paid freemium candidates. */
  includePaid?: boolean;
}

const metaByNorm = (meta: Record<string, ModelsDevModel>): Map<string, ModelsDevModel> => {
  const m = new Map<string, ModelsDevModel>();
  for (const [id, v] of Object.entries(meta)) m.set(normKey(id), v);
  return m;
};

const isChat = (m?: ModelsDevModel): boolean => Boolean(m?.tool_call || m?.reasoning);

/** Use card descriptions to identify non-chat models missing from models.dev. */
function looksNonChat(text?: string): boolean {
  if (!text) return false;
  return /(text-to-speech|tts|speech|audio|voice|embedding|retrieval|rerank|ocr|object detection|3d object|video|image generation|pose|driving|detector|moderation|translation|safety model|guard)/i.test(
    text
  );
}

export async function computeReport(inputs: ReportInputs): Promise<Report> {
  const profile = inputs.profile ?? NVIDIA_PROFILE;
  const meta = metaByNorm(inputs.meta);
  const accountSet = new Set(inputs.account.map(normKey));
  const cfgSet = new Set(inputs.configured.map(normKey));
  const cfgIdByNorm = new Map(inputs.configured.map((id) => [normKey(id), id] as const));

  const siteByNorm = new Map<string, SiteModel>();
  for (const c of inputs.siteCards) siteByNorm.set(normKey(`${c.publisher}/${c.slug}`), c);

  const rows = new Map<string, ModelRow>(); // normKey -> row (deduplicated)

  const originOf = (hasSite: boolean, hasMd: boolean): ModelRow["origin"] =>
    hasSite && hasMd ? "site+md" : hasSite ? "site" : hasMd ? "md" : "account";

  // ---------- 1) site catalog (primary discovery source for NVIDIA)
  for (const card of inputs.siteCards) {
    const key = normKey(`${card.publisher}/${card.slug}`);
    const m = meta.get(key);
    const configured = cfgSet.has(key);
    const base: ModelRow = {
      id: cfgIdByNorm.get(key) ?? m?.id ?? `${card.publisher}/${card.slug}`,
      name: m?.name ?? card.name,
      origin: originOf(true, Boolean(m)),
      configured,
      status: "unverified",
      freeEndpoint: Boolean(card.freeEndpoint),
      deprecationDays: card.deprecationDays,
      deprecationSource: card.deprecationDays != null ? "site" : undefined,
      description: card.description,
      meta: m,
      url: card.url,
    };

    if (!card.freeEndpoint) {
      // Configured models without a Free Endpoint badge still need probing.
      base.status = configured ? "inconclusive" : "notfree";
      if (!configured) base.note = "no Free Endpoint badge (container/download); not a config candidate";
      rows.set(key, base);
      continue;
    }

    if (configured) {
      if (!accountSet.has(key)) {
        base.status = "inconclusive"; // Probe decides in stage 5a.
        base.note = "awaiting probe (absent from /v1/models)";
      } else {
        base.status = "alive";
        if (card.deprecationDays != null) {
          base.status = "deprecating";
        } else if (m?.status === "deprecated") {
          base.status = "deprecating";
          base.deprecationSource = "modelsdev";
        }
      }
      rows.set(key, base);
      continue;
    }

    base.status = "unverified";
    rows.set(key, base);
  }

  // ---------- 2) account models without site cards
  for (const id of inputs.account) {
    const key = normKey(id);
    if (rows.has(key)) continue;
    const m = meta.get(key);
    const configured = cfgSet.has(key);
    const free = profile.freeFilter ? profile.isFree(id, m) : undefined;
    const row: ModelRow = {
      id,
      name: m?.name,
      origin: m ? "md" : "account",
      configured,
      status: "unverified",
      freeEndpoint: free,
      meta: m,
    };

    if (profile.probeDirect) {
      // For profiles without a site catalog, account listings do not guarantee a route.
      if (configured) {
        if (profile.probeAccountConfigured) {
          row.status = "unverified";
          row.note = "awaiting probe (account listing does not guarantee the route)";
        } else {
          row.status = "alive";
        }
      } else if (profile.freeFilter && !free) {
        // Paid freemium routes are excluded unless explicitly requested.
        if (inputs.includePaid) {
          row.paidModel = true;
          row.freeEndpoint = true;
          row.note = "[$] paid route — included by opt-in (--include-paid)";
        } else {
          row.status = "notfree";
          row.note = "paid route listed by the account, but excluded from the free whitelist";
        }
      }
      // Unconfigured free models remain unverified and are probed when appropriate.
    } else if (!m) {
      row.status = "nonchat";
      row.note = "listed by the account without metadata (possibly embedding/rerank/vision)";
    } else {
      row.status = configured ? "alive" : "unverified";
      row.note = configured ? undefined : "absent from models.dev and site catalog; probe before use";
    }
    rows.set(key, row);
  }

  // ---------- 3) models.dev entries absent from the site and account
  for (const [id, m] of Object.entries(inputs.meta)) {
    const key = normKey(id);
    if (rows.has(key)) continue;
    const configured = cfgSet.has(key);
    const free = profile.freeFilter ? profile.isFree(id, m) : undefined;
    const isFreeProfile = profile.probeDirect && !profile.freeFilter; // Google/Groq: the full catalog is eligible.
    rows.set(key, {
      id,
      name: m.name,
      origin: "md",
      configured,
      status:
        profile.freeFilter && !configured && !free
          ? inputs.includePaid
            ? "unverified"
            : "notfree"
          : "unverified",
      freeEndpoint: profile.freeFilter ? free : isFreeProfile ? true : undefined,
      paidModel: profile.freeFilter && !free && inputs.includePaid ? true : undefined,
      meta: m,
      note: profile.freeFilter
        ? free || configured
          ? "free on models.dev, absent from /v1/models; awaiting probe"
          : "paid on models.dev; excluded from the free whitelist"
        : isFreeProfile
          ? "only on models.dev, absent from account listing; probe before use"
          : "only on models.dev; absent from site and /v1/models",
    });
    if (profile.freeFilter && !free && inputs.includePaid) {
      const r = rows.get(key)!;
      r.freeEndpoint = true;
      r.note = "[$] paid route — included by opt-in (--include-paid)";
    }
  }

  // ---------- 4) ghosts: configured models absent from all sources
  for (const id of inputs.configured) {
    const key = normKey(id);
    if (rows.has(key)) continue;
    rows.set(key, {
      id,
      origin: "account",
      configured: true,
      status: "inconclusive", // The probe decides.
      freeEndpoint: profile.freeFilter ? profile.isFree(id) : undefined,
      note: "in config but absent from site, account, and models.dev; awaiting probe",
    });
  }

  const probeDirect = async (row: ModelRow): Promise<ResolveResult> => {
    const verdict = await probeChatModel(inputs.apiKey, row.id, inputs.timeoutMs ?? 20_000, profile);
    return {
      apiId: verdict === "alive" || verdict === "alive-paid" || verdict === "alive-quota" ? row.id : undefined,
      verdict,
      probed: true,
    };
  };

  // ---------- 5) probes (concurrency: four)
  let probes = 0;
  if (!inputs.noProbe) {
    const queue: Array<() => Promise<void>> = [];

    const applyConfiguredVerdict = (row: ModelRow, r: ResolveResult): void => {
      if (r.verdict === "alive") {
        row.status =
          row.deprecationDays != null || (profile.freeFilter && row.meta?.status === "deprecated")
            ? "deprecating"
            : "alive";
        if (profile.freeFilter && row.meta?.status === "deprecated") row.deprecationSource = "modelsdev";
        if (row.note?.includes("probe") || row.note?.includes("listing")) row.note = undefined;
        if (!accountSet.has(normKey(row.id)) && row.status === "alive" && !profile.probeAccountConfigured) {
          row.status = "deprecating";
          row.note = "absent from /v1/models but still responds (sunset); remove only after it stops";
        }
      } else if (r.verdict === "alive-quota") {
        row.status = row.deprecationDays != null ? "deprecating" : "alive";
        row.note = "429 — active but quota/rate limited (free tier)";
      } else if (r.verdict === "alive-paid") {
        row.status = "paid";
        row.note = "route exists but is balance-blocked; this is not a dead model";
      } else if (r.verdict === "gone") {
        row.status = "dead";
        row.note = profile.hasSite
          ? "probe confirmed the route is gone (HTTP 410 Gone / 404)"
          : "probe confirmed the route is gone (model_retired / no channel / 404)";
      } else {
        row.status = "deprecating";
        row.note = "probe inconclusive (queue/thinking/network); never removed automatically";
      }
    };

    const probeRow = async (row: ModelRow): Promise<ResolveResult> => {
      probes++;
      if (profile.probeDirect) return probeDirect(row);
      const s = slugOf(row.id);
      return resolveSlugId(s.publisher, s.slug, inputs.apiKey, {
        knownId: accountSet.has(normKey(row.id)) ? row.id : row.meta?.id,
        refresh: inputs.refresh,
        timeoutMs: inputs.timeoutMs,
        profile,
      });
    };

    // 5a. Probe all uncertain configured models and ghosts.
    for (const row of rows.values()) {
      if (row.configured && (row.status === "inconclusive" || row.status === "unverified")) {
        queue.push(async () => {
          const r = await probeRow(row);
          applyConfiguredVerdict(row, r);
        });
      }
    }

    // 5b. Probe new candidates and filter out non-chat models.
    const isCandidate = (row: ModelRow): boolean => {
      if (row.configured) return false;
      if (row.freeEndpoint) return true; // Site-free, free freemium, or paid by opt-in.
      // Without a free filter, Google/Groq candidates must be listed by the account.
      return !profile.freeFilter && profile.probeDirect && accountSet.has(normKey(row.id));
    };
    for (const row of rows.values()) {
      if (isCandidate(row) && row.status === "unverified") {
        queue.push(async () => {
          // Trusted account candidates skip probes to save quota.
          if (accountSet.has(normKey(row.id)) && !profile.probeAccountCandidates) {
            markChatWorthiness(row);
            if (row.status === "unverified") row.status = "new-ready";
            return;
          }
          const r = await probeRow(row);
          if (r.verdict === "alive") {
            if (r.apiId && normKey(r.apiId) !== normKey(row.id)) row.apiId = r.apiId;
            markChatWorthiness(row);
            if (row.status === "unverified") row.status = "new-ready";
          } else if (r.verdict === "alive-quota") {
            markChatWorthiness(row);
            if (row.status === "unverified") {
              row.status = "new-ready";
              row.note = "429 — active but quota/rate limited (free tier)";
            }
          } else if (r.verdict === "alive-paid") {
            if (row.paidModel) {
              // An opted-in paid route without balance is not usable.
              row.status = "notfree";
              row.freeEndpoint = false;
              row.paidModel = false;
              row.note = "route exists but requires a balance (403); add balance or remove the opt-in";
            } else {
              row.status = "notfree";
              row.freeEndpoint = false;
              row.note = "route exists but requires a balance (403); excluded from the free whitelist";
            }
          } else if (r.verdict === "gone") {
            row.status = "dead";
            row.note = profile.hasSite
              ? "Free Endpoint badge, but route returns 404/410; not usable"
              : row.paidModel
                ? "listed paid ID is retired or has no channel; not usable"
                : "listed free ID is retired or has no channel; not usable";
          } else {
            row.status = "inconclusive";
            row.note = "probe inconclusive (queue/network); retry later";
          }
        });
      }
    }

    const workers = Array.from({ length: 4 }, async () => {
      for (;;) {
        const task = queue.shift();
        if (!task) return;
        await task();
      }
    });
    await Promise.all(workers);
  }

  // ---------- 6) distribute rows into four report sections
  const report: Report = {
    freeEndpoint: [],
    noFreeEndpoint: [],
    modelsdevOnly: [],
    rest: [],
    stats: {
      probes,
      accountCount: inputs.account.length,
      metaCount: Object.keys(inputs.meta).length,
      siteCount: inputs.siteCards.length,
    },
  };
  const order = {
    "new-ready": 0,
    alive: 1,
    deprecating: 2,
    dead: 3,
    paid: 4,
    inconclusive: 5,
    unverified: 6,
    notfree: 7,
    nonchat: 8,
  } as const;
  const wantSection1 = (row: ModelRow): boolean => {
    if (row.configured) return true; // The user's active model set.
    if (row.freeEndpoint || row.paidModel) return true;
    // For Google/Groq, the account listing is the actual offer.
    if (profile.probeDirect && !profile.freeFilter && row.origin === "account") return true;
    return false;
  };
  for (const row of rows.values()) {
    if (row.status === "nonchat") {
      report.rest.push(row);
    } else if (wantSection1(row)) {
      report.freeEndpoint.push(row);
    } else if (row.status === "notfree") {
      report.noFreeEndpoint.push(row);
    } else if (row.origin === "md") {
      report.modelsdevOnly.push(row);
    } else {
      report.rest.push(row);
    }
  }
  const byOrder = (a: ModelRow, b: ModelRow) => order[a.status] - order[b.status] || a.id.localeCompare(b.id);
  report.freeEndpoint.sort(byOrder);
  report.noFreeEndpoint.sort(byOrder);
  report.modelsdevOnly.sort(byOrder);
  report.rest.sort(byOrder);
  return report;
}

/** Mark an active candidate ready only if it appears to be a chat model. */
function markChatWorthiness(row: ModelRow): void {
  if (row.meta) {
    if (!isChat(row.meta)) {
      row.status = "nonchat";
      row.note = "responds but has no tool_call/reasoning metadata on models.dev (not chat)";
    }
    return;
  }
  if (looksNonChat(row.description)) {
    row.status = "nonchat";
    row.note = "responds, but its description indicates a non-chat model (TTS/embedding/vision…)";
  }
  // Ambiguous descriptions without metadata remain candidates for the user to decide.
}

/** Split publisher/slug while allowing dots in IDs. */
function slugOf(id: string): { publisher: string; slug: string } {
  const [publisher, ...rest] = id.split("/");
  return { publisher, slug: rest.join("/") };
}

/** Return reasoning_effort variant values from models.dev. */
export function effortValues(m?: ModelsDevModel, profile: ProviderProfile = NVIDIA_PROFILE): string[] {
  const opts = m?.reasoning_options?.find((o) => o.type === "effort")?.values;
  if (opts?.length) return opts;
  if (m?.reasoning) return [...profile.defaultEffortValues];
  return [];
}
