// Resolve a provider ID to the matching ProviderProfile.
//
// Kept separate to avoid a circular import between profile.ts (built-ins) and
// managed.ts (persisted custom profiles).

import { allCustomProfiles } from "./managed";
import { allProfiles, getProfile, NVIDIA_PROFILE, type ProfileName, type ProviderProfile } from "./profile";

/**
 * Resolve a provider profile:
 * - Explicit `--profile` takes precedence, except `custom` requires an ID.
 * - Registered custom provider IDs resolve to their stored profile.
 * - Built-in IDs or matching baseURLs resolve to built-in profiles.
 * - Fall back to NVIDIA for legacy compatibility.
 */
export function resolveProfile(providerId?: string, explicit?: ProfileName): ProviderProfile {
  if (explicit && explicit !== "custom") return getProfile(explicit);

  if (providerId) {
    // 1) Registered custom profiles take priority because their IDs are user-defined.
    const custom = allCustomProfiles().find((p) => p.providerId === providerId);
    if (custom) return custom;

    // 2) Built-ins by ID or matching baseURL.
    for (const p of allProfiles()) {
      if (p.providerId === providerId || p.providerUrlPattern.test(providerId)) return p;
    }

    if (explicit === "custom") {
      throw new Error(
        `Custom profile "${providerId}" is not registered. Create it with: nimsync init --profile custom --provider ${providerId} --base-url <url> --key-env <VAR>`
      );
    }
  }
  return NVIDIA_PROFILE;
}
