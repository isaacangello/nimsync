// Provider profiles supported by nimsync.
//
// NVIDIA is the default profile to preserve the original interface and behavior.
// Tiers follow the free-first approach; paid routes are always opt-in:
//   free     — requires only a free key (NVIDIA trial, Google AI Studio, Groq)
//   freemium — includes free routes (AIHubMix -free/:free, OpenRouter :free)
//   paid     — requires balance or credits (user-defined custom profiles)
//   local    — runs locally (Ollama is detected; OpenCode provides integration)

import type { ModelsDevModel } from "../types";

export type ProfileName = "nvidia" | "aihubmix" | "google" | "groq" | "openrouter" | "custom";
export type Tier = "free" | "freemium" | "paid" | "local";
export type ProbeClassification = "gone" | "alive-paid" | "alive-quota" | null;

export interface ProviderProfile {
  name: ProfileName;
  providerId: string;
  label: string;
  catalogId: string; // models.dev catalog ID.
  baseURL: string;
  backupBaseURL?: string;
  envKeys: string[];
  initApiKeyEnv: string;
  keyExample: string;
  dedicatedKeyPrefix: string;
  marker: string;
  providerUrlPattern: RegExp;
  hasSite: boolean;
  /** Account listings do not guarantee that the route responds. */
  probeAccountConfigured: boolean;
  probeAccountCandidates: boolean;
  defaultEffortValues: string[];
  /** free=trial/free key · freemium=free subset · paid · local */
  tier: Tier;
  tierLabel: string;
  /** Where to create a free key, when applicable. */
  getKeyUrl?: string;
  /** Provider block `package` value (aisdk:<npm> or a native OpenCode package). */
  configPackage: string;
  /** Whether the native OpenCode provider knows the endpoint (omit settings.baseURL). */
  configBaseURL: boolean;
  /** Display name written by init. */
  initialLabel: string;
  /** Probe by ID directly; false probes NVIDIA site slug variants. */
  probeDirect: boolean;
  /** Classify paid routes as "notfree" for freemium profiles. */
  freeFilter: boolean;
  isFree: (id: string, meta?: ModelsDevModel) => boolean;
  classifyProbe: (status: number, body: string) => ProbeClassification;
}

const nvidiaFree = () => true;
const zeroCostFree = (id: string, meta?: ModelsDevModel): boolean =>
  /(?:-free|:free)$/i.test(id) || (meta?.cost?.input === 0 && meta.cost.output === 0);
const openrouterFree = (id: string, meta?: ModelsDevModel): boolean =>
  /:free$/i.test(id) || (meta?.cost?.input === 0 && meta.cost.output === 0);

export const NVIDIA_PROFILE: ProviderProfile = {
  name: "nvidia",
  providerId: "nvidia-nim",
  label: "NVIDIA NIM",
  catalogId: "nvidia",
  baseURL: "https://integrate.api.nvidia.com/v1",
  envKeys: ["NVIDIA_API_KEY"],
  initApiKeyEnv: "NVIDIA_API_KEY",
  keyExample: "nvapi-...",
  dedicatedKeyPrefix: "NVIDIA_KEY_",
  marker: " ·NIM",
  providerUrlPattern: /nvidia/i,
  hasSite: true,
  probeAccountConfigured: false,
  probeAccountCandidates: false,
  defaultEffortValues: ["low", "high", "max"],
  tier: "free",
  tierLabel: "free (NVIDIA trial)",
  getKeyUrl: "https://build.nvidia.com",
  configPackage: "aisdk:@ai-sdk/openai-compatible",
  configBaseURL: true,
  initialLabel: "NVIDIA (selected models)",
  probeDirect: false,
  freeFilter: false,
  isFree: nvidiaFree,
  classifyProbe: (status) => (status === 404 || status === 410 ? "gone" : null),
};

export const AIHUBMIX_PROFILE: ProviderProfile = {
  name: "aihubmix",
  providerId: "aihubmix",
  label: "AIHubMix",
  catalogId: "aihubmix",
  baseURL: "https://aihubmix.com/v1",
  backupBaseURL: "https://api.inferera.com/v1",
  envKeys: ["AIHUBMIX_API_KEY", "AIHUBMIX"],
  initApiKeyEnv: "AIHUBMIX_API_KEY",
  keyExample: "sk-...",
  dedicatedKeyPrefix: "AIHUBMIX_KEY_",
  marker: " ·MIX",
  providerUrlPattern: /aihubmix|inferera/i,
  hasSite: false,
  probeAccountConfigured: true,
  probeAccountCandidates: true,
  defaultEffortValues: [],
  tier: "freemium",
  tierLabel: "freemium (only -free/:free by default)",
  getKeyUrl: "https://aihubmix.com",
  configPackage: "aisdk:@ai-sdk/openai-compatible",
  configBaseURL: true,
  initialLabel: "AIHubMix (free models)",
  probeDirect: true,
  freeFilter: true,
  isFree: zeroCostFree,
  classifyProbe: (status, body) => {
    if (status === 404 && /model_retired/i.test(body)) return "gone";
    if (status === 400 && /no_available_channel/i.test(body)) return "gone";
    if (status === 403 && /balance is insufficient|insufficient balance/i.test(body)) return "alive-paid";
    return null;
  },
};

export const GOOGLE_PROFILE: ProviderProfile = {
  name: "google",
  providerId: "google",
  label: "Google AI Studio",
  catalogId: "google",
  baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
  envKeys: ["GOOGLE_API_KEY", "GEMINI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"],
  initApiKeyEnv: "GOOGLE_API_KEY",
  keyExample: "AIza...",
  dedicatedKeyPrefix: "GOOGLE_KEY_",
  marker: " ·GEM",
  providerUrlPattern: /google|generativelanguage/i,
  hasSite: false,
  probeAccountConfigured: true,
  probeAccountCandidates: false, // AI Studio's account listing is trusted; save probes.
  defaultEffortValues: ["low", "high"],
  tier: "free",
  tierLabel: "free (account quota in AI Studio)",
  getKeyUrl: "https://aistudio.google.com/apikey",
  configPackage: "aisdk:@ai-sdk/google",
  configBaseURL: false, // The native package knows the endpoint.
  initialLabel: "Google AI Studio (free)",
  probeDirect: true,
  freeFilter: false, // The full catalog is eligible; quota is per account, not per model.
  isFree: nvidiaFree,
  classifyProbe: (status) => {
    if (status === 404) return "gone";
    if (status === 429) return "alive-quota"; // Free-tier quota; the model exists.
    return null;
  },
};

export const GROQ_PROFILE: ProviderProfile = {
  name: "groq",
  providerId: "groq",
  label: "Groq",
  catalogId: "groq",
  baseURL: "https://api.groq.com/openai/v1",
  envKeys: ["GROQ_API_KEY"],
  initApiKeyEnv: "GROQ_API_KEY",
  keyExample: "gsk_...",
  dedicatedKeyPrefix: "GROQ_KEY_",
  marker: " ·GROQ",
  providerUrlPattern: /groq/i,
  hasSite: false,
  probeAccountConfigured: true,
  probeAccountCandidates: false,
  defaultEffortValues: [],
  tier: "free",
  tierLabel: "free (account quota)",
  getKeyUrl: "https://console.groq.com/keys",
  configPackage: "aisdk:@ai-sdk/openai-compatible",
  configBaseURL: true,
  initialLabel: "Groq (free)",
  probeDirect: true,
  freeFilter: false,
  isFree: nvidiaFree,
  classifyProbe: (status) => {
    if (status === 404 || status === 410) return "gone";
    if (status === 429) return "alive-quota";
    return null;
  },
};

export const OPENROUTER_PROFILE: ProviderProfile = {
  name: "openrouter",
  providerId: "openrouter",
  label: "OpenRouter",
  catalogId: "openrouter",
  baseURL: "https://openrouter.ai/api/v1",
  envKeys: ["OPENROUTER_API_KEY"],
  initApiKeyEnv: "OPENROUTER_API_KEY",
  keyExample: "sk-or-v1-...",
  dedicatedKeyPrefix: "OPENROUTER_KEY_",
  marker: " ·OR",
  providerUrlPattern: /openrouter/i,
  hasSite: false,
  probeAccountConfigured: true,
  probeAccountCandidates: true, // :free routes may be unavailable.
  defaultEffortValues: [],
  tier: "freemium",
  tierLabel: "freemium (only :free by default)",
  getKeyUrl: "https://openrouter.ai/keys",
  configPackage: "aisdk:@openrouter/ai-sdk-provider",
  configBaseURL: false,
  initialLabel: "OpenRouter (:free)",
  probeDirect: true,
  freeFilter: true,
  isFree: openrouterFree,
  classifyProbe: (status, body) => {
    if (status === 404) return "gone";
    if (status === 402) return "alive-paid";
    if (status === 403 && /insufficient|credit/i.test(body)) return "alive-paid";
    if (status === 429) return "alive-quota";
    return null;
  },
};

export const PROFILES: Record<Exclude<ProfileName, "custom">, ProviderProfile> = {
  nvidia: NVIDIA_PROFILE,
  google: GOOGLE_PROFILE,
  groq: GROQ_PROFILE,
  openrouter: OPENROUTER_PROFILE,
  aihubmix: AIHUBMIX_PROFILE,
};

/** Return built-in profiles in free-first order. */
export function allProfiles(): ProviderProfile[] {
  return [NVIDIA_PROFILE, GOOGLE_PROFILE, GROQ_PROFILE, OPENROUTER_PROFILE, AIHUBMIX_PROFILE];
}

const TIER_ORDER: Record<Tier, number> = { free: 0, freemium: 1, paid: 2, local: 3 };

export function tierOrder(tier: Tier): number {
  return TIER_ORDER[tier];
}

export function isProfileName(value: string): value is ProfileName {
  return value === "nvidia" || value === "aihubmix" || value === "google" || value === "groq" || value === "openrouter" || value === "custom";
}

export function getProfile(name: ProfileName = "nvidia"): ProviderProfile {
  if (name === "custom") throw new Error('Profile "custom" is created at runtime (init --profile custom --base-url ...).');
  return PROFILES[name];
}

/** Infer the profile from --provider without requiring a redundant --profile flag. */
export function inferProfile(providerId?: string, explicit?: ProfileName): ProviderProfile {
  if (explicit && explicit !== "custom") return getProfile(explicit);
  if (providerId) {
    for (const p of allProfiles()) {
      if (p.providerId === providerId || p.providerUrlPattern.test(providerId)) return p;
    }
  }
  return NVIDIA_PROFILE;
}

// ---------- custom profiles ----------

/** Persisted definition of a custom profile created by `init --profile custom`. */
export interface CustomProfileDef {
  providerId: string;
  label: string;
  baseURL: string;
  envKeys: string[];
  initApiKeyEnv: string;
  keyExample: string;
  marker: string;
  tier: Tier;
  catalogId?: string; // Optional best-effort models.dev lookup ID.
  createdAt: string;
  version: string;
}

/** Build a runtime ProviderProfile from its persisted definition. */
export function customProfileFromDef(def: CustomProfileDef): ProviderProfile {
  const freemium = def.tier === "freemium";
  return {
    name: "custom",
    providerId: def.providerId,
    label: def.label,
    catalogId: def.catalogId ?? def.providerId,
    baseURL: def.baseURL,
    envKeys: def.envKeys,
    initApiKeyEnv: def.initApiKeyEnv,
    keyExample: def.keyExample,
    dedicatedKeyPrefix: `${def.providerId.toUpperCase().replace(/-/g, "_")}_KEY_`,
    marker: def.marker,
    providerUrlPattern: new RegExp(def.providerId.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&"), "i"),
    hasSite: false,
    probeAccountConfigured: true,
    probeAccountCandidates: true,
    defaultEffortValues: [],
    tier: def.tier,
    tierLabel: def.tier === "freemium" ? "freemium (custom)" : def.tier === "paid" ? "paid (custom)" : String(def.tier),
    configPackage: "aisdk:@ai-sdk/openai-compatible",
    configBaseURL: true,
    initialLabel: def.label,
    probeDirect: true,
    freeFilter: freemium,
    isFree: freemium ? zeroCostFree : nvidiaFree,
    classifyProbe: (status, body) => {
      if (status === 404) return "gone";
      if (status === 402) return "alive-paid";
      if (status === 403 && /insufficient|balance|credit/i.test(body)) return "alive-paid";
      if (status === 429) return "alive-quota";
      return null;
    },
  };
}
