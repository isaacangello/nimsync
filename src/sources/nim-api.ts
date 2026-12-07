// Source 1: GET /v1/models from an OpenAI-compatible API using the account key.
// Account listings aid discovery; probes still determine route status.

import { NVIDIA_PROFILE, type ProviderProfile } from "../core/profile";

const NIM_BASE = NVIDIA_PROFILE.baseURL;

export async function fetchAccountModels(
  apiKey: string,
  timeoutMs = 30_000,
  baseURL = NIM_BASE
): Promise<string[]> {
  const res = await fetch(`${baseURL.replace(/\/$/, "")}/models`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`GET /v1/models -> HTTP ${res.status} (invalid key or unavailable API)`);
  }
  const data = (await res.json()) as { data?: Array<{ id?: string }> };
  const ids = (data.data ?? [])
    .map((m) => m.id)
    .filter((id): id is string => typeof id === "string");
  return ids.sort();
}

/**
 * Send a minimal probe. Inconclusive responses (timeout/network/queue/unknown
 * balance) never authorize removal. Profiles classify unavailable/paid routes.
 */
export async function probeChatModel(
  apiKey: string,
  model: string,
  timeoutMs = 30_000,
  baseURL = NIM_BASE,
  profile: ProviderProfile = NVIDIA_PROFILE
): Promise<"alive" | "alive-paid" | "alive-quota" | "gone" | "inconclusive"> {
  try {
    const res = await fetch(`${baseURL.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "Reply with exactly: OK" }],
        max_tokens: 8,
        temperature: 0.6,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) {
      await res.text().catch(() => {});
      return "alive";
    }
    const body = await res.text().catch(() => "");
    return profile.classifyProbe(res.status, body) ?? "inconclusive";
  } catch {
    return "inconclusive";
  }
}
