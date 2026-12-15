import type { Attribution } from "../../core/attribution";

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  copy: "©",
  nbsp: " ",
};

const decodeEntities = (text: string): string =>
  text.replace(
    /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z]+));/g,
    (entity, decimal?: string, hex?: string, fieldName?: string) => {
      if (fieldName !== undefined)
        return Object.hasOwn(NAMED_ENTITIES, fieldName)
          ? NAMED_ENTITIES[fieldName]!
          : entity;
      const codePoint = Number.parseInt(decimal ?? hex!, decimal ? 10 : 16);
      return codePoint > 0 &&
        codePoint <= 0x10ffff &&
        (codePoint < 0xd800 || codePoint > 0xdfff)
        ? String.fromCodePoint(codePoint)
        : "�";
    },
  );

const normalizeSpace = (text: string): string =>
  text.replace(/\s+/g, " ").trim();

const linkTarget = (attributes: string): string | undefined => {
  const matched =
    /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(
      attributes,
    );
  if (!matched) return undefined;
  const inputValue = decodeEntities(
    matched[1] ?? matched[2] ?? matched[3] ?? "",
  ).trim();
  try {
    const url = new URL(inputValue);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
};

/** Extract credit text and HTTP(S) links. Ignore scripts, styles and markup. */
export const parseAttributionHtml = (markup: string): Attribution[] => {
  const attributions: Attribution[] = [];
  const addCredit = (raw: string, url?: string) => {
    const text = normalizeSpace(decodeEntities(raw));
    if (!text) return;
    attributions.push(url ? { text, url } : { text });
  };
  const inputSource = markup.replace(
    /<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi,
    " ",
  );
  const tag = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  let text = "";
  let anchor: { url?: string; text: string } | undefined;
  let location = 0;
  for (
    let match = tag.exec(inputSource);
    match;
    match = tag.exec(inputSource)
  ) {
    const content = inputSource
      .slice(location, match.index)
      .replace(/[<>]/g, " ");
    if (anchor) anchor.text += content;
    else text += content;
    location = match.index + match[0].length;
    const endIndex = match[1] === "/";
    const fieldName = match[2]!.toLowerCase();
    if (fieldName !== "a") {
      if (anchor) anchor.text += " ";
      else text += " ";
      continue;
    }
    if (!endIndex && !anchor) {
      addCredit(text);
      text = "";
      anchor = { url: linkTarget(match[3] ?? ""), text: "" };
    } else if (endIndex && anchor) {
      addCredit(anchor.text, anchor.url);
      anchor = undefined;
    }
  }
  const rest = inputSource.slice(location).replace(/[<>]/g, " ");
  if (anchor) addCredit(anchor.text + rest, anchor.url);
  else addCredit(text + rest);
  return attributions;
};

/** Deduplicate by text and URL in input order. */
export const uniqueAttributions = (
  attributions: Iterable<Attribution>,
): Attribution[] => {
  const visited = new Set<string>();
  const distinct: Attribution[] = [];
  for (const attribution of attributions) {
    const lookupKey = attribution.text + "\n" + (attribution.url ?? "");
    if (visited.has(lookupKey)) continue;
    visited.add(lookupKey);
    distinct.push(attribution);
  }
  return distinct;
};

export const attributionsOf = (items: readonly unknown[]): Attribution[] =>
  uniqueAttributions(
    items.flatMap((item) =>
      typeof item === "string" ? parseAttributionHtml(item) : [],
    ),
  );
