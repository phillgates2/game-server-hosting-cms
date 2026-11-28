/** Mod identifiers are also interpolated into shell scripts and, for ET, paths. */
export const MOD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const sourceGames = new Set(["tf2", "counter-strike-source", "gmod", "l4d2"]);

export function modVariableForGame(slug: string | null): string | null {
  if (slug === "wolfenstein-et") return "ET_MOD";
  return slug && sourceGames.has(slug) ? "MOD_PLATFORM" : null;
}

/** Missing values are allowed for older servers and use their template default. */
export function validateModVariable(slug: string | null, variables: Record<string, unknown>): string | null {
  const key = modVariableForGame(slug);
  if (!key || variables[key] === undefined || variables[key] === null) return null;
  if (typeof variables[key] !== "string" || !MOD_ID_PATTERN.test(variables[key] as string)) {
    return `${key} must be 1–64 characters, starting with a letter or number and using only letters, numbers, underscores or hyphens.`;
  }
  return null;
}
