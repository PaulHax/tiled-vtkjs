/**
 * Based on src/symbol/{get_anchors,check_max_angle,projection}.ts.
 * Space glyphs in tile units at the anchor scale before projection.
 * MapLibre GL JS 6.19.0, Copyright (c) 2023, MapLibre contributors.
 * Includes Mapbox GL JS v1.13, Copyright (c) 2020, Mapbox.
 * See THIRD_PARTY_NOTICES.md for BSD 3-Clause terms.
 */

export type Anchor = Readonly<{
  x: number;
  y: number;
  /** Direction along the segment in radians. */
  angle: number;
  /** Segment index relative to the start of this path. */
  segment: number;
}>;

export type LineAnchorOptions = Readonly<{
  /** Anchor spacing in tile units. */
  spacing: number;
  /** Turn limit in radians. */
  maxAngle: number;
  /** Shaped label width. */
  textWidth?: number;
  /** CSS width of the icon. */
  iconWidth?: number;
  glyphSize: number;
  /** Conversion from shaping to tile units at layout size. */
  boxScale: number;
  /** Scale against native tile zoom. */
  overscaling: number;
  /** Exclude anchors outside [0, extent). */
  extent: number;
}>;

const separation = (ax: number, ay: number, bx: number, by: number) => {
  const deltaX = bx - ax;
  const deltaY = by - ay;
  return Math.sqrt(deltaX * deltaX + deltaY * deltaY);
};

const interpolate = (from: number, to: number, t: number) =>
  from + t * (to - from);

export const lineLength = (
  coords: ArrayLike<number>,
  firstItem: number,
  stop: number,
): number => {
  let spanLength = 0;
  for (let position = firstItem; position < stop - 1; position++)
    spanLength += separation(
      coords[2 * position]!,
      coords[2 * position + 1]!,
      coords[2 * position + 2]!,
      coords[2 * position + 3]!,
    );
  return spanLength;
};

/** Measure curvature over the full label. */
export const checkMaxAngle = (
  coords: ArrayLike<number>,
  firstItem: number,
  stop: number,
  anchorPoint: Anchor,
  textLength: number,
  windowSize: number,
  maxAngle: number,
): boolean => {
  if (textLength === 0) return true;
  const x = (itemIndex: number) => coords[2 * (firstItem + itemIndex)]!;
  const y = (itemIndex: number) => coords[2 * (firstItem + itemIndex) + 1]!;
  const count = stop - firstItem;

  let px = anchorPoint.x;
  let py = anchorPoint.y;
  let itemIndex = anchorPoint.segment + 1;
  let anchorSpacing = 0;
  while (anchorSpacing > -textLength / 2) {
    itemIndex--;
    if (itemIndex < 0) return false;
    anchorSpacing -= separation(x(itemIndex), y(itemIndex), px, py);
    px = x(itemIndex);
    py = y(itemIndex);
  }
  anchorSpacing += separation(
    x(itemIndex),
    y(itemIndex),
    x(itemIndex + 1),
    y(itemIndex + 1),
  );
  itemIndex++;

  const cornerPoints: { distance: number; angleDelta: number }[] = [];
  let head = 0;
  let totalAngle = 0;
  while (anchorSpacing < textLength / 2) {
    if (itemIndex + 1 >= count) return false;
    const incomingAngle = Math.atan2(
      y(itemIndex - 1) - y(itemIndex),
      x(itemIndex - 1) - x(itemIndex),
    );
    const outgoingAngle = Math.atan2(
      y(itemIndex) - y(itemIndex + 1),
      x(itemIndex) - x(itemIndex + 1),
    );
    const turnAngle = Math.abs(
      ((incomingAngle - outgoingAngle + 3 * Math.PI) % (Math.PI * 2)) - Math.PI,
    );
    cornerPoints.push({ distance: anchorSpacing, angleDelta: turnAngle });
    totalAngle += turnAngle;
    while (anchorSpacing - cornerPoints[head]!.distance > windowSize)
      totalAngle -= cornerPoints[head++]!.angleDelta;
    if (totalAngle > maxAngle) return false;
    itemIndex++;
    anchorSpacing += separation(
      x(itemIndex - 1),
      y(itemIndex - 1),
      x(itemIndex),
      y(itemIndex),
    );
  }
  return true;
};

const turnWindow = (
  settings: Pick<LineAnchorOptions, "textWidth" | "glyphSize" | "boxScale">,
) =>
  settings.textWidth !== undefined
    ? (3 / 5) * settings.glyphSize * settings.boxScale
    : 0;

const shapedWidth = (
  settings: Pick<LineAnchorOptions, "textWidth" | "iconWidth">,
) => Math.max(settings.textWidth ?? 0, settings.iconWidth ?? 0);

const sampleLine = (
  coords: ArrayLike<number>,
  firstItem: number,
  stop: number,
  cursor: number,
  interval: number,
  windowSize: number,
  maxAngle: number,
  textLength: number,
  crossesTileEdge: boolean,
  atMiddle: boolean,
  tileExtent: number,
): Anchor[] => {
  const halfLabelLength = textLength / 2;
  const length = lineLength(coords, firstItem, stop);
  let distanceAlongLine = 0;
  let anchorOffset = cursor - interval;
  const anchors: Anchor[] = [];
  for (let position = firstItem; position < stop - 1; position++) {
    const ax = coords[2 * position]!;
    const ay = coords[2 * position + 1]!;
    const bx = coords[2 * position + 2]!;
    const by = coords[2 * position + 3]!;
    const segmentLength = separation(ax, ay, bx, by);
    const angle = Math.atan2(by - ay, bx - ax);
    while (anchorOffset + interval < distanceAlongLine + segmentLength) {
      anchorOffset += interval;
      const t = (anchorOffset - distanceAlongLine) / segmentLength;
      const localX = interpolate(ax, bx, t);
      const localY = interpolate(ay, by, t);
      if (
        localX >= 0 &&
        localX < tileExtent &&
        localY >= 0 &&
        localY < tileExtent &&
        anchorOffset - halfLabelLength >= 0 &&
        anchorOffset + halfLabelLength <= length
      ) {
        const anchorPoint: Anchor = {
          x: Math.round(localX),
          y: Math.round(localY),
          angle,
          segment: position - firstItem,
        };
        if (
          !windowSize ||
          checkMaxAngle(
            coords,
            firstItem,
            stop,
            anchorPoint,
            textLength,
            windowSize,
            maxAngle,
          )
        )
          anchors.push(anchorPoint);
      }
    }
    distanceAlongLine += segmentLength;
  }
  if (!atMiddle && anchors.length === 0 && !crossesTileEdge)
    return sampleLine(
      coords,
      firstItem,
      stop,
      distanceAlongLine / 2,
      interval,
      windowSize,
      maxAngle,
      textLength,
      crossesTileEdge,
      true,
      tileExtent,
    );
  return anchors;
};

/** Choose evenly spaced positions on the clipped path. */
export const getAnchors = (
  coords: ArrayLike<number>,
  firstItem: number,
  stop: number,
  settings: LineAnchorOptions,
): Anchor[] => {
  const { maxAngle, glyphSize, boxScale, overscaling, extent } = settings;
  const windowSize = turnWindow(settings);
  const labelWidth = shapedWidth(settings);
  const textLength = labelWidth * boxScale;
  const x0 = coords[2 * firstItem]!;
  const y0 = coords[2 * firstItem + 1]!;
  const crossesTileEdge =
    x0 === 0 || x0 === extent || y0 === 0 || y0 === extent;
  const spacing = Math.max(settings.spacing, textLength + settings.spacing / 4);
  const endPadding = glyphSize * 2;
  const offset = !crossesTileEdge
    ? ((labelWidth / 2 + endPadding) * boxScale * overscaling) % spacing
    : ((spacing / 2) * overscaling) % spacing;
  return sampleLine(
    coords,
    firstItem,
    stop,
    offset,
    spacing,
    windowSize,
    maxAngle,
    textLength,
    crossesTileEdge,
    false,
    extent,
  );
};

/** Use the path midpoint for line-center. */
export const getCenterAnchor = (
  coords: ArrayLike<number>,
  firstItem: number,
  stop: number,
  settings: Pick<
    LineAnchorOptions,
    "maxAngle" | "textWidth" | "iconWidth" | "glyphSize" | "boxScale"
  >,
): Anchor | undefined => {
  const windowSize = turnWindow(settings);
  const labelLength = shapedWidth(settings) * settings.boxScale;
  const midpoint = lineLength(coords, firstItem, stop) / 2;
  let distanceAlongLine = 0;
  for (let position = firstItem; position < stop - 1; position++) {
    const ax = coords[2 * position]!;
    const ay = coords[2 * position + 1]!;
    const bx = coords[2 * position + 2]!;
    const by = coords[2 * position + 3]!;
    const segmentLength = separation(ax, ay, bx, by);
    if (distanceAlongLine + segmentLength > midpoint) {
      const t = (midpoint - distanceAlongLine) / segmentLength;
      const anchorPoint: Anchor = {
        x: Math.round(interpolate(ax, bx, t)),
        y: Math.round(interpolate(ay, by, t)),
        angle: Math.atan2(by - ay, bx - ax),
        segment: position - firstItem,
      };
      return !windowSize ||
        checkMaxAngle(
          coords,
          firstItem,
          stop,
          anchorPoint,
          labelLength,
          windowSize,
          settings.maxAngle,
        )
        ? anchorPoint
        : undefined;
    }
    distanceAlongLine += segmentLength;
  }
  return undefined;
};

/** Tile position with y increasing downward and angle in radians. */
export type LinePosition = Readonly<{
  x: number;
  y: number;
  angle: number;
}>;

/** Follow the path in either direction by the signed glyph offset. */
export const placeAlongLine = (
  coords: ArrayLike<number>,
  firstItem: number,
  stop: number,
  anchorPoint: Anchor,
  cursor: number,
  reverseDirection: boolean,
): LinePosition | undefined => {
  let heading = cursor > 0 ? 1 : -1;
  let angle = 0;
  if (reverseDirection) {
    heading *= -1;
    angle = Math.PI;
  }
  if (heading < 0) angle += Math.PI;
  const count = stop - firstItem;
  let itemIndex = heading > 0 ? anchorPoint.segment : anchorPoint.segment + 1;
  let currentX = anchorPoint.x;
  let currentY = anchorPoint.y;
  let prevX = currentX;
  let prevY = currentY;
  let distanceAlongLine = 0;
  let edgeLength = 0;
  const target = Math.abs(cursor);
  while (distanceAlongLine + edgeLength <= target) {
    itemIndex += heading;
    if (itemIndex < 0 || itemIndex >= count) return undefined;
    distanceAlongLine += edgeLength;
    prevX = currentX;
    prevY = currentY;
    currentX = coords[2 * (firstItem + itemIndex)]!;
    currentY = coords[2 * (firstItem + itemIndex) + 1]!;
    edgeLength = separation(prevX, prevY, currentX, currentY);
  }
  const t = (target - distanceAlongLine) / edgeLength;
  return {
    x: interpolate(prevX, currentX, t),
    y: interpolate(prevY, currentY, t),
    angle: angle + Math.atan2(currentY - prevY, currentX - prevX),
  };
};

/** Reverse labels whose projected endpoints run right to left. */
export const labelNeedsFlip = (firstX: number, lastX: number): boolean =>
  firstX > lastX;
