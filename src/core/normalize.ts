// Normalize model IDs: site slugs use hyphens/underscores, while API IDs use dots.
// "z-ai/glm-5-3-flash" (site) and "z-ai/glm-5.3-flash" (API) are equivalent.
// Canonical key: lowercase and remove [-._] from each segment.

export function normKey(id: string): string {
  return id
    .toLowerCase()
    .split("/")
    .map((part) => part.replace(/[-._]/g, ""))
    .join("/");
}

/** Sugerir nome de env var dedicada: "z-ai/glm-5.3-flash" -> NVIDIA_KEY_Z_AI_GLM_5_3_FLASH. */
export function envNameForModel(id: string, prefix = "NVIDIA_KEY_"): string {
  return (
    prefix +
    id
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
  );
}
