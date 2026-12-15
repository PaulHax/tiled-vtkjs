/**
 * Based on src/symbol/{shaping,tagged_string}.ts. Runs are horizontal,
 * in logical order, with one font and one glyph per code point.
 * MapLibre GL JS 6.19.0, Copyright (c) 2023, MapLibre contributors.
 * Includes Mapbox GL JS v1.13, Copyright (c) 2020, Mapbox.
 * See THIRD_PARTY_NOTICES.md for BSD 3-Clause terms.
 */

import type { GlyphMetrics } from "./glyphPbf";

/** One em equals 24 glyph pixels. */
export const ONE_EM = 24;

/** Shaping units from the top edge to the baseline. */
export const SHAPING_DEFAULT_OFFSET = -17;

export type SymbolAnchor =
  | "center"
  | "left"
  | "right"
  | "top"
  | "bottom"
  | "top-left"
  | "top-right"
  | "bottom-left"
  | "bottom-right";

export type TextJustify = "left" | "center" | "right";

export type GlyphLookup = (charCode: number) => GlyphMetrics | undefined;

/** Offsets from the anchor in shaping units. */
export type PositionedGlyph = Readonly<{
  codePoint: number;
  x: number;
  y: number;
  metrics: GlyphMetrics;
}>;

export type PositionedLine = {
  readonly glyphs: readonly PositionedGlyph[];
};

/** Bounds relative to the anchor, y down. */
export type Shaping = Readonly<{
  lines: readonly PositionedLine[];
  top: number;
  bottom: number;
  left: number;
  right: number;
  text: string;
}>;

export type ShapeTextOptions = Readonly<{
  /** Wrap width in shaping units. Paths never wrap. */
  maxWidth: number;
  lineHeight: number;
  anchor: SymbolAnchor;
  justify: TextJustify;
  /** Extra shaping units between glyphs. Cursive scripts use none. */
  spacing: number;
  offset: readonly [number, number];
}>;

const BREAK_AFTER = new Set([
  0x0a, 0x0d, 0x20, 0x26, 0x29, 0x2b, 0x2d, 0x2f, 0xad, 0xb7, 0x200b, 0x2010,
  0x2013, 0x2027,
]);
const BREAK_BEFORE = new Set([0x28]);

const IDEOGRAPHIC_BREAKS =
  /[˪˫⺀-⿟⿰-〿ぁ-ゖゝ-ゟァ-ヺヽ-ヿㄅ-ㄯㆠ-䶿一-ꒌ꒐-꓆豈-舘並-龎︐-︟︰-﹏＀-￯]|\uD81B[\uDFE0-\uDFFF]|[\uD81C-\uD822\uD840-\uD868\uD86A-\uD86D\uD86F-\uD872\uD874-\uD879\uD880-\uD883\uD885-\uD88C][\uDC00-\uDFFF]|\uD823[\uDC00-\uDCD5\uDCFF-\uDD1E\uDD80-\uDDF2]|\uD82B[\uDFF0-\uDFFF]|\uD82C[\uDC00-\uDEFB]|\uD83C[\uDE00-\uDEFF]|\uD869[\uDC00-\uDEDF\uDF00-\uDFFF]|\uD86E[\uDC00-\uDC1D\uDC20-\uDFFF]|\uD873[\uDC00-\uDEAD\uDEB0-\uDFFF]|\uD87A[\uDC00-\uDFE0\uDFF0-\uDFFF]|\uD87B[\uDC00-\uDE5D]|\uD87E[\uDC00-\uDE1D]|\uD884[\uDC00-\uDF4A\uDF50-\uDFFF]|\uD88D[\uDC00-\uDC79]/i;

const NO_WORD_SPACES =
  /[ก-ฺเ-๎ກຂຄຆ-ຊຌ-ຣລວ-ຽເ-ໄໆ່-໎ໜ-ໟༀ-ཇཉ-ཬཱ-ྗྙ-ྼ྾-࿌࿎-࿔࿙࿚က-ဿၐ-ႏႚ-႟ក-៓ៗៜ៝ᥐ-ᥭᥰ-ᥴᦀ-ᦫᦰ-ᧉ᧞᧟ᨠ-ᩞ᩠-᩼᪠-᪭ᬀ-ᭌ᭎-᭿ꦀ-꧍꧐-꧙꧞-ꧯꧺ-ꧾꩠ-ꫂꫛ-꫟]|\uD805[\uDF00-\uDF1A\uDF1D-\uDF2B\uDF3A\uDF3B\uDF3F-\uDF46]/i;

const CURSIVE_RANGES =
  /[؀-؄؆-؋؍-ؚ؜-؞ؠ-ؿف-يٖ-ٯٱ-ۜ۞-܍܏-݊ݍ-ݿ߀-ߺ߽-߿ࡀ-࡛࡞ࡠ-ࡪࡰ-࢑ࢗ-ࣣ࣡-ࣿ᠀᠁᠄᠆-᠙ᠠ-ᡸᢀ-ᢪꡀ-꡷ﭐ-ﴽ﵀-﷏ﷰ-﷿ﹰ-ﹴﹶ-ﻼ]|\uD802[\uDEC0-\uDEE6\uDEEB-\uDEF6\uDF80-\uDF91\uDF99-\uDF9C\uDFA9-\uDFAF]|\uD803[\uDD00-\uDD27\uDD30-\uDD39\uDE60-\uDE7E\uDEC2-\uDEC7\uDED0-\uDED8\uDEFA-\uDEFF\uDF30-\uDF59\uDF70-\uDF89\uDFB0-\uDFCB]|\uD805[\uDE60-\uDE6C]|\uD82F[\uDC00-\uDC6A\uDC70-\uDC7C\uDC80-\uDC88\uDC90-\uDC99\uDC9C-\uDC9F]|\uD83A[\uDD00-\uDD4B\uDD50-\uDD59\uDD5E\uDD5F]/;

const isWhitespace = (charCode: number) =>
  /\s/u.test(String.fromCodePoint(charCode));

export const allowsLetterSpacing = (content: string): boolean => {
  for (const char of content) if (CURSIVE_RANGES.test(char)) return false;
  return true;
};

export const codePointsOf = (content: string): number[] =>
  Array.from(content, (char) => char.codePointAt(0)!);

export type Mutable<T> = { -readonly [K in keyof T]: T[K] };

type LineBreak = Readonly<{
  index: number;
  x: number;
  prior: LineBreak | undefined;
  badness: number;
}>;

const breakCost = (
  lineWidth: number,
  idealWidth: number,
  cost: number,
  lastItem: boolean,
) => {
  const linePenalty = (lineWidth - idealWidth) ** 2;
  if (lastItem)
    return lineWidth < idealWidth ? linePenalty / 2 : linePenalty * 2;
  return linePenalty + Math.abs(cost) * cost;
};

const breakPenalty = (
  charCode: number,
  nextValue: number,
  penalizableIdeographicBreak: boolean,
) => {
  let cost = 0;
  if (charCode === 0x0a || charCode === 0x0d) cost -= 10000;
  if (penalizableIdeographicBreak) cost += 150;
  if (charCode === 0x28 || charCode === 0xff08) cost += 50;
  if (nextValue === 0x29 || nextValue === 0xff09) cost += 50;
  return cost;
};

const scoreBreak = (
  itemIndex: number,
  localX: number,
  idealWidth: number,
  choices: readonly LineBreak[],
  cost: number,
  lastItem: boolean,
): LineBreak => {
  let prior: LineBreak | undefined;
  let bestMatch = breakCost(localX, idealWidth, cost, lastItem);
  for (const option of choices) {
    const inputValue =
      breakCost(localX - option.x, idealWidth, cost, lastItem) + option.badness;
    if (inputValue <= bestMatch) {
      prior = option;
      bestMatch = inputValue;
    }
  }
  return { index: itemIndex, x: localX, prior, badness: bestMatch };
};

const breaksOf = (last: LineBreak | undefined): number[] => {
  const indexData: number[] = [];
  for (let at = last; at; at = at.prior) indexData.push(at.index);
  return indexData.reverse();
};

const wordStarts = (charCodes: readonly number[]): Set<number> => {
  const content = String.fromCodePoint(...charCodes);
  const lineStarts = new Set<number>();
  for (const { index: itemIndex } of new Intl.Segmenter(undefined, {
    granularity: "word",
  }).segment(content))
    lineStarts.add(itemIndex);
  return lineStarts;
};

/** Break positions count code points. */
export const lineBreaks = (
  charCodes: readonly number[],
  advance: (charCode: number) => number | undefined,
  interval: number,
  maxWidth: number,
): number[] => {
  const advanceOf = (charCode: number) => {
    const inputValue = advance(charCode);
    return inputValue === undefined ? 0 : inputValue + interval;
  };
  let total = 0;
  for (const charCode of charCodes) total += advanceOf(charCode);
  const hasNewline = charCodes.some(
    (charCode) => charCode === 0x0a || charCode === 0x0d,
  );
  if (interval >= 0 && total > 0 && total <= maxWidth && !hasNewline)
    return [charCodes.length];

  const choices: LineBreak[] = [];
  const idealWidth = total / Math.max(1, Math.ceil(total / maxWidth));
  const zeroWidthSpaces = charCodes.includes(0x200b);
  let wordList: Set<number> | undefined;
  let localX = 0;
  let utf16Index = 0;
  for (let itemIndex = 0; itemIndex < charCodes.length; itemIndex++) {
    const charCode = charCodes[itemIndex]!;
    if (itemIndex > 0) {
      const previousCodePoint = charCodes[itemIndex - 1]!;
      const isIdeographic = IDEOGRAPHIC_BREAKS.test(
        String.fromCodePoint(previousCodePoint),
      );
      const unspaced =
        NO_WORD_SPACES.test(String.fromCodePoint(previousCodePoint)) &&
        NO_WORD_SPACES.test(String.fromCodePoint(charCode));
      if (
        BREAK_AFTER.has(previousCodePoint) ||
        isIdeographic ||
        (itemIndex + 1 < charCodes.length && BREAK_BEFORE.has(charCode)) ||
        (unspaced && (wordList ??= wordStarts(charCodes)).has(utf16Index))
      )
        choices.push(
          scoreBreak(
            itemIndex,
            localX,
            idealWidth,
            choices,
            breakPenalty(
              previousCodePoint,
              charCode,
              isIdeographic && zeroWidthSpaces,
            ),
            false,
          ),
        );
    }
    if (!isWhitespace(charCode)) localX += advanceOf(charCode);
    utf16Index += charCode > 0xffff ? 2 : 1;
  }
  return breaksOf(
    scoreBreak(charCodes.length, localX, idealWidth, choices, 0, true),
  );
};

export const anchorAlignment = (
  anchorPoint: SymbolAnchor,
): { horizontal: number; vertical: number } => ({
  horizontal: anchorPoint.endsWith("right")
    ? 1
    : anchorPoint.endsWith("left")
      ? 0
      : 0.5,
  vertical: anchorPoint.startsWith("bottom")
    ? 1
    : anchorPoint.startsWith("top")
      ? 0
      : 0.5,
});

const trimmed = (charCodes: readonly number[]): readonly number[] => {
  let begin = 0;
  let stop = charCodes.length;
  while (begin < stop && isWhitespace(charCodes[begin]!)) begin++;
  while (stop > begin && isWhitespace(charCodes[stop - 1]!)) stop--;
  return charCodes.slice(begin, stop);
};

/** Lay out one horizontal run. */
export const shapeText = (
  content: string,
  fontGlyph: GlyphLookup,
  {
    maxWidth,
    lineHeight,
    anchor: anchorPoint,
    justify,
    spacing,
    offset: cursor,
  }: ShapeTextOptions,
): Shaping | undefined => {
  const charCodes = codePointsOf(content);
  const advance = (charCode: number) => fontGlyph(charCode)?.advance;
  const breaks = lineBreaks(charCodes, advance, spacing, maxWidth);
  const justification = justify === "right" ? 1 : justify === "left" ? 0 : 0.5;
  const paths: { glyphs: Mutable<PositionedGlyph>[] }[] = [];
  let y = 0;
  let widestLine = 0;
  let begin = 0;
  for (const end of breaks) {
    const line = trimmed(charCodes.slice(begin, end));
    begin = end;
    const fontGlyphs: Mutable<PositionedGlyph>[] = [];
    paths.push({ glyphs: fontGlyphs });
    let localX = 0;
    for (const charCode of line) {
      const measurements = fontGlyph(charCode);
      if (!measurements) continue;
      fontGlyphs.push({
        codePoint: charCode,
        x: localX,
        y: y + SHAPING_DEFAULT_OFFSET,
        metrics: measurements,
      });
      localX += measurements.advance + spacing;
    }
    if (fontGlyphs.length > 0) {
      widestLine = Math.max(localX - spacing, widestLine);
      if (justification !== 0) {
        const last = fontGlyphs[fontGlyphs.length - 1]!;
        const indentWidth = (last.x + last.metrics.advance) * justification;
        for (const placed of fontGlyphs) placed.x -= indentWidth;
      }
    }
    y += lineHeight;
  }
  if (paths.every((pathLine) => pathLine.glyphs.length === 0)) return undefined;

  const { horizontal, vertical } = anchorAlignment(anchorPoint);
  const shiftX = (justification - horizontal) * widestLine;
  const baselineOffset =
    lineHeight < 0
      ? -y * vertical - SHAPING_DEFAULT_OFFSET
      : -vertical * paths.length * lineHeight + 0.5 * lineHeight;
  for (const pathLine of paths)
    for (const placed of pathLine.glyphs) {
      placed.x += shiftX;
      placed.y += baselineOffset;
    }
  const top = cursor[1] - vertical * y;
  const left = cursor[0] - horizontal * widestLine;
  return {
    lines: paths,
    top,
    bottom: top + y,
    left,
    right: left + widestLine,
    text: content,
  };
};

/** Bounds in CSS pixels relative to the anchor at scale 1. */
export type PositionedIcon = Readonly<{
  top: number;
  bottom: number;
  left: number;
  right: number;
}>;

export const shapeIcon = (
  boxWidth: number,
  boxHeight: number,
  cursor: readonly [number, number],
  anchorPoint: SymbolAnchor,
): PositionedIcon => {
  const { horizontal, vertical } = anchorAlignment(anchorPoint);
  const left = cursor[0] - boxWidth * horizontal;
  const top = cursor[1] - boxHeight * vertical;
  return { top, bottom: top + boxHeight, left, right: left + boxWidth };
};
