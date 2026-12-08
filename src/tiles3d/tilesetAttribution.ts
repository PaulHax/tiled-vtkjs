import type { Attribution } from "../core/attribution";

const MAX_CREDITS = 32;
const MAX_TEXT = 4096;
const MAX_URL = 4096;

export const copyrightNames = (text: unknown): readonly string[] =>
  typeof text === "string" && text.length <= MAX_TEXT
    ? [
        ...new Set(
          text
            .split(";")
            .map((source) => source.trim())
            .filter(Boolean),
        ),
      ].slice(0, MAX_CREDITS)
    : [];

export const readTilesetAttribution = (
  extras: unknown,
): readonly Attribution[] => {
  if (!extras || typeof extras !== "object" || Array.isArray(extras)) return [];
  const value = Reflect.get(extras, "attribution");
  const entries = Array.isArray(value) ? value.slice(0, MAX_CREDITS) : [value];
  const credits: Attribution[] = [];
  for (const entry of entries) {
    if (typeof entry === "string") {
      credits.push(...copyrightNames(entry).map((text) => ({ text })));
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const text = Reflect.get(entry, "text");
    const link = Reflect.get(entry, "url");
    if (typeof text !== "string" || !text.trim() || text.length > MAX_TEXT)
      continue;
    let url: string | undefined;
    if (typeof link === "string" && link.length <= MAX_URL) {
      try {
        const safe = new URL(link);
        if (
          ["http:", "https:"].includes(safe.protocol) &&
          !safe.username &&
          !safe.password
        )
          url = safe.href;
      } catch {
        // Invalid URLs cannot be used as credit links.
      }
    }
    credits.push({ text: text.trim(), ...(url ? { url } : {}) });
  }
  return credits.slice(0, MAX_CREDITS);
};
