/** Renderer-neutral reader for explicit tilesets and the supported implicit profile. */

import {
  IDENTITY,
  affineProblem,
  linearDeterminant,
  multiply,
} from "../core/mat4";
import {
  readMemoryResponse,
  type BufferedResponse,
} from "../core/memoryResponse";
import type { MemoryWork } from "../core/memoryResources";

import { regionBounds } from "./regionBounds";
import {
  createTilesetRequestPolicy,
  fetchTilesetRequest,
  TilesetRequestError,
  tilesetDocumentUrl,
  type TilesetRequestOptions,
  type TilesetTransportInit,
} from "./requestPolicy";
import {
  MAX_TILESET_CHILDREN,
  MAX_TILESET_DOCUMENT_BYTES,
  MAX_TILESET_TILES,
  MAX_TILESET_TREE_DEPTH,
} from "./tilesetLimits";

export type GeometricErrorScale = "maximum" | "horizontal";

export type TilesetContentFetch = (
  url: string,
  options: TilesetTransportInit & { readonly signal: AbortSignal },
) => Promise<
  BufferedResponse & {
    readonly ok: boolean;
    readonly status: number;
    readonly statusText: string;
    arrayBuffer(): Promise<ArrayBuffer>;
  }
>;

export type TileContentRequest = {
  readonly id: string;
  readonly url: string;
};

export type TilesetFetchResponse = Partial<BufferedResponse> & {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText: string;
  json(): Promise<unknown>;
};

export type TilesetFetch = (
  url: string,
  init: TilesetTransportInit,
) => Promise<TilesetFetchResponse>;

export type TilesetBox = {
  readonly center: readonly [number, number, number];
  /** Three column vectors (x, y, z half axes), flattened in that order. */
  readonly halfAxes: readonly [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
};

export type TilesetSphere = {
  readonly center: TilesetBox["center"];
  readonly radius: number;
};

export type TilesetRegion = {
  readonly region: readonly [
    west: number,
    south: number,
    east: number,
    north: number,
    low: number,
    high: number,
  ];
  readonly bounds: TilesetBox;
};

export type TilesetBoundingVolume = TilesetBox | TilesetSphere | TilesetRegion;

export const encloseTilesetVolume = (
  volume: TilesetBoundingVolume,
): TilesetBox => {
  if ("region" in volume) return volume.bounds;
  if ("radius" in volume) {
    const r = volume.radius;
    return { center: volume.center, halfAxes: [r, 0, 0, 0, r, 0, 0, 0, r] };
  }
  return volume;
};

export type TilesetRefinement = "add" | "replace";

export type TilesetAsset = {
  readonly version: "1.0" | "1.1";
  readonly gltfUpAxis: "X" | "Y" | "Z";
  readonly copyright?: string;
};

export type TileContentReference = {
  readonly uri: string;
  readonly path: string;
  readonly boundingVolume?: TilesetBoundingVolume;
};

export type TilesetTile = {
  /** Stable explicit-hierarchy path (`root`, `root/0`, ...). */
  readonly id: string;
  readonly geometricError: number;
  readonly boundingVolume: TilesetBoundingVolume;
  /** Tile-local column-major affine transform. */
  readonly transform: readonly number[];
  /** Parent-to-child accumulated column-major transform, retained as f64 numbers. */
  readonly worldTransform: readonly number[];
  readonly refine: TilesetRefinement;
  readonly contents: readonly TileContentReference[];
  readonly viewerRequestVolume?: TilesetBoundingVolume;
  readonly children: readonly TilesetTile[];
  /** Present only on the document root of an implicit quadtree. */
  readonly implicitTiling?: TilesetImplicitTiling;
  /** Present on lazily materialized implicit tiles. */
  readonly implicitAddress?: ImplicitTileAddress;
};

export type ImplicitTileAddress = {
  readonly level: number;
  readonly x: number;
  readonly y: number;
};

export type TilesetImplicitTiling = {
  readonly subdivisionScheme: "QUADTREE";
  readonly subtreeLevels: number;
  readonly availableLevels: number;
  readonly subtreeUriTemplate: string;
  readonly contentUriTemplate: string;
  /** Tileset-level schema used by subtree property tables. */
  readonly metadataSchema: Readonly<Record<string, unknown>>;
};

export type TilesetSource = {
  readonly asset: TilesetAsset;
  readonly root: TilesetTile;
  /** Every tile, in stable pre-order of source-document child order. */
  readonly tileById: ReadonlyMap<string, TilesetTile>;
};

export type LoadTilesetOptions = TilesetRequestOptions & {
  readonly endpoint: string;
  readonly fetch?: TilesetFetch;
  readonly signal?: AbortSignal;
  readonly memory?: MemoryWork;
};

/** Base class for errors which identify a constrained-profile path. */
export class TilesetProfileError extends Error {
  readonly path: string;

  constructor(message: string, path: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TilesetProfileError";
    this.path = path;
  }
}

/** The document is shaped correctly enough to identify an unsupported feature. */
export class TilesetUnsupportedError extends TilesetProfileError {
  readonly feature: string;

  constructor(feature: string, path: string) {
    super(`unsupported 3D Tiles profile feature ${feature} at ${path}`, path);
    this.name = "TilesetUnsupportedError";
    this.feature = feature;
  }
}

/** The document or URI violates the accepted profile. */
export class TilesetValidationError extends TilesetProfileError {
  constructor(
    path: string,
    readonly reason: string,
    options?: ErrorOptions,
  ) {
    super(`invalid 3D Tiles value at ${path}: ${reason}`, path, options);
    this.name = "TilesetValidationError";
  }
}

const documentLimitError = () =>
  new TilesetValidationError(
    "tileset",
    `document exceeds the ${MAX_TILESET_DOCUMENT_BYTES}-byte limit`,
  );

export const readTilesetDocumentBytes = (
  response: BufferedResponse,
  signal?: AbortSignal,
  work?: MemoryWork,
): Promise<ArrayBuffer> =>
  readMemoryResponse(response, work, signal, {
    maximumBytes: MAX_TILESET_DOCUMENT_BYTES,
    error: documentLimitError,
  });

export const parseTilesetDocument = (content: ArrayBuffer): unknown => {
  if (content.byteLength > MAX_TILESET_DOCUMENT_BYTES)
    throw documentLimitError();
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(content),
    );
  } catch {
    throw new TilesetValidationError("tileset", "response is not valid JSON");
  }
};

/** Network, HTTP-status, or JSON transport failure. */
export class TilesetFetchError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super("failed to fetch 3D Tiles source: " + message);
    this.name = "TilesetFetchError";
  }
}

const objectAt = (value: unknown, path: string): Record<string, unknown> => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TilesetValidationError(path, "expected an object");
  }
  return value as Record<string, unknown>;
};

const finiteAtLeastZero = (value: unknown, path: string): number => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TilesetValidationError(path, "expected a finite number >= 0");
  }
  return value;
};

export const integerAtLeast = (
  value: unknown,
  minimum: number,
  path: string,
): number => {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) {
    throw new TilesetValidationError(
      path,
      `expected a safe integer >= ${minimum}`,
    );
  }
  return value as number;
};

const finiteArray = (
  value: unknown,
  length: number,
  path: string,
): number[] => {
  if (
    !Array.isArray(value) ||
    value.length !== length ||
    !value.every((entry) => typeof entry === "number" && Number.isFinite(entry))
  ) {
    throw new TilesetValidationError(
      path,
      `expected exactly ${length} finite numbers`,
    );
  }
  return [...value] as number[];
};

const determinant3 = (m: readonly number[]): number =>
  m[0]! * (m[4]! * m[8]! - m[7]! * m[5]!) -
  m[3]! * (m[1]! * m[8]! - m[7]! * m[2]!) +
  m[6]! * (m[1]! * m[5]! - m[4]! * m[2]!);

/** Test linear independence without imposing a minimum box size in meters. */
export const boxAxesSpanVolume = (axes: readonly number[]): boolean => {
  const lengths = [0, 3, 6].map((offset) =>
    Math.hypot(axes[offset]!, axes[offset + 1]!, axes[offset + 2]!),
  );
  if (lengths.some((length) => !Number.isFinite(length) || length === 0))
    return false;
  const normalized = axes.map(
    (value, index) => value / lengths[Math.floor(index / 3)]!,
  );
  return Math.abs(determinant3(normalized)) > Number.EPSILON;
};

const affineMatrix = (value: unknown, path: string): readonly number[] => {
  if (value === undefined) return IDENTITY;
  const matrix = finiteArray(value, 16, path);
  if (affineProblem(matrix) !== null) {
    throw new TilesetValidationError(
      path,
      "expected a column-major affine matrix",
    );
  }
  if (Math.abs(linearDeterminant(matrix)) <= Number.EPSILON) {
    throw new TilesetValidationError(path, "transform must be invertible");
  }
  return Object.freeze(matrix);
};

const normalizeEndpoint = (endpoint: string): string => {
  if (typeof endpoint !== "string" || endpoint.length === 0) {
    throw new TilesetValidationError("endpoint", "expected a non-empty string");
  }
  if (endpoint.includes("?") || endpoint.includes("#")) {
    throw new TilesetValidationError(
      "endpoint",
      "query and fragment are not allowed",
    );
  }
  const normalized = endpoint.replace(/\/+$/, "");
  if (normalized.length === 0) {
    throw new TilesetValidationError(
      "endpoint",
      "root endpoint is not allowed",
    );
  }
  return normalized;
};

const decodeRepeatedly = (uri: string): string[] => {
  const values = [uri];
  for (let count = 0; count < 4; count += 1) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(values.at(-1)!);
    } catch (error) {
      throw new TilesetValidationError("uri", "malformed percent escape", {
        cause: error,
      });
    }
    if (decoded === values.at(-1)) break;
    values.push(decoded);
  }
  return values;
};

/**
 * Resolve a content URI without granting URL semantics to the reference.
 * Only relative, same-root POSIX paths survive; endpoint identity is retained.
 */
export const resolveTilesetContentUri = (
  endpoint: string,
  uri: string,
): string => {
  const base = normalizeEndpoint(endpoint);
  if (typeof uri !== "string" || uri.length === 0) {
    throw new TilesetValidationError("uri", "expected a non-empty string");
  }
  if (
    /^[A-Za-z][A-Za-z\d+.-]*:/.test(uri) ||
    uri.startsWith("/") ||
    uri.includes("\\") ||
    uri.includes("?") ||
    uri.includes("#")
  ) {
    throw new TilesetValidationError(
      "uri",
      "expected a relative same-root path",
    );
  }

  const decodedForms = decodeRepeatedly(uri);
  for (const decoded of decodedForms) {
    if (
      /^[A-Za-z][A-Za-z\d+.-]*:/.test(decoded) ||
      decoded.includes("\\") ||
      decoded.startsWith("/") ||
      decoded.includes("?") ||
      decoded.includes("#")
    ) {
      throw new TilesetValidationError(
        "uri",
        "encoded absolute path is not allowed",
      );
    }
    if (decoded.split("/").some((segment) => segment === "..")) {
      throw new TilesetValidationError("uri", "path escapes the tileset root");
    }
  }

  // Percent-encoded separators change path topology and are rejected even if
  // the decoded result happens to normalize inside the root.
  if (decodedForms.some((decoded) => /%(?:2f|5c)/i.test(decoded))) {
    throw new TilesetValidationError(
      "uri",
      "encoded path separators are not allowed",
    );
  }

  const normalizedSegments = uri
    .split("/")
    .filter((segment) => segment !== ".");
  if (
    normalizedSegments.length === 0 ||
    normalizedSegments.some((segment) => segment.length === 0)
  ) {
    throw new TilesetValidationError(
      "uri",
      "empty path segment is not allowed",
    );
  }
  return `${base}/${normalizedSegments.join("/")}`;
};

const boundingVolume = (
  value: unknown,
  path: string,
): TilesetBoundingVolume => {
  const volume = objectAt(value, path);
  const names = ["box", "sphere", "region"].filter((name) => name in volume);
  if (names.length === 0)
    throw new TilesetUnsupportedError("boundingVolume", path);
  if (names.length > 1) {
    throw new TilesetValidationError(
      path,
      "expected one box, sphere, or region",
    );
  }
  if ("sphere" in volume) {
    const raw = finiteArray(volume.sphere, 4, `${path}.sphere`);
    const radius = finiteAtLeastZero(raw[3], `${path}.sphere[3]`);
    return Object.freeze({
      center: Object.freeze([raw[0]!, raw[1]!, raw[2]!] as const),
      radius,
    });
  }
  if ("region" in volume) {
    const raw = finiteArray(volume.region, 6, `${path}.region`);
    const region = Object.freeze(raw) as TilesetRegion["region"];
    const [west, south, east, north, low, high] = region;
    if (
      Math.abs(west) > Math.PI ||
      Math.abs(east) > Math.PI ||
      south < -Math.PI / 2 ||
      north > Math.PI / 2 ||
      south > north ||
      low > high
    ) {
      throw new TilesetValidationError(
        `${path}.region`,
        "invalid geographic or height bounds",
      );
    }
    return Object.freeze({ region, bounds: regionBounds(region) });
  }
  const raw = finiteArray(volume.box, 12, `${path}.box`);
  const halfAxes = raw.slice(3);
  if (!boxAxesSpanVolume(halfAxes)) {
    throw new TilesetValidationError(
      `${path}.box`,
      "box half axes must span a volume",
    );
  }
  return Object.freeze({
    center: Object.freeze(raw.slice(0, 3)) as unknown as TilesetBox["center"],
    halfAxes: Object.freeze(halfAxes) as unknown as TilesetBox["halfAxes"],
  });
};

const tileRefine = (
  value: unknown,
  inherited: TilesetRefinement | undefined,
  path: string,
): TilesetRefinement => {
  if (value === undefined && inherited !== undefined) return inherited;
  const normalized =
    typeof value === "string" ? value.toLowerCase() : undefined;
  if (normalized === "add" || normalized === "replace") return normalized;
  throw new TilesetValidationError(path, 'expected "ADD" or "REPLACE"');
};

const placedTransform = (
  parent: readonly number[],
  local: readonly number[],
  path: string,
): readonly number[] => {
  if (local === IDENTITY) return parent;
  if (parent === IDENTITY) return local;
  const composed = multiply(parent, local);
  if (composed.some((value) => !Number.isFinite(value))) {
    throw new TilesetValidationError(path, "composed transform is not finite");
  }
  return Object.freeze(composed);
};

const tileContent = (
  value: unknown,
  path: string,
  version: TilesetAsset["version"],
): TileContentReference => {
  const raw = objectAt(value, path);
  if ("url" in raw && "uri" in raw) {
    throw new TilesetValidationError(path, 'expected either "url" or "uri"');
  }
  const spelling = "url" in raw ? "url" : "uri";
  const sourcePath = path + "." + spelling;
  if (spelling === "url" && version === "1.1") {
    throw new TilesetUnsupportedError("content.url", sourcePath);
  }
  const uri = raw[spelling];
  if (typeof uri !== "string" || uri.trim().length === 0) {
    throw new TilesetValidationError(sourcePath, "expected a non-empty string");
  }
  return Object.freeze({
    uri,
    path: sourcePath,
    ...(raw.boundingVolume === undefined
      ? {}
      : {
          boundingVolume: boundingVolume(
            raw.boundingVolume,
            path + ".boundingVolume",
          ),
        }),
  });
};

const tileContents = (
  raw: Record<string, unknown>,
  path: string,
  version: TilesetAsset["version"],
): readonly TileContentReference[] => {
  if (raw.contents === undefined) {
    return Object.freeze(
      raw.content === undefined
        ? []
        : [tileContent(raw.content, path + ".content", version)],
    );
  }
  if (raw.content !== undefined) {
    throw new TilesetValidationError(
      path,
      'expected either "content" or "contents"',
    );
  }
  if (!Array.isArray(raw.contents) || raw.contents.length === 0) {
    throw new TilesetValidationError(
      path + ".contents",
      "expected a non-empty array",
    );
  }
  return Object.freeze(
    raw.contents.map((entry, index) =>
      tileContent(entry, path + ".contents[" + index + "]", version),
    ),
  );
};

const implicitTemplate = (
  value: unknown,
  path: string,
  extension: ".subtree" | ".glb" | ".gltf",
): string => {
  if (typeof value !== "string" || value.length === 0) {
    throw new TilesetValidationError(path, "expected a non-empty string");
  }
  const placeholders = value.match(/\{[^}]*\}/gu) ?? [];
  for (const name of ["level", "x", "y"] as const) {
    if (
      placeholders.filter((candidate) => candidate === `{${name}}`).length !== 1
    ) {
      throw new TilesetValidationError(
        path,
        `expected exactly one {${name}} placeholder`,
      );
    }
  }
  if (
    placeholders.length !== 3 ||
    value.replace(/\{(?:level|x|y)\}/gu, "").includes("{") ||
    value.replace(/\{(?:level|x|y)\}/gu, "").includes("}")
  ) {
    throw new TilesetValidationError(path, "unsupported template placeholder");
  }
  const substituted = substituteImplicitTemplate(value, {
    level: 0,
    x: 0,
    y: 0,
  });
  if (!substituted.toLowerCase().endsWith(extension)) {
    throw new TilesetValidationError(path, `expected a ${extension} path`);
  }
  try {
    resolveTilesetContentUri("implicit", substituted);
  } catch (error) {
    throw new TilesetValidationError(
      path,
      "template must be a relative same-root path",
      {
        cause: error,
      },
    );
  }
  return value;
};

export const substituteImplicitTemplate = (
  template: string,
  address: ImplicitTileAddress,
): string =>
  template
    .replace("{level}", String(address.level))
    .replace("{x}", String(address.x))
    .replace("{y}", String(address.y));

type ParseContext = {
  readonly asset: TilesetAsset;
  readonly metadataSchema?: Readonly<Record<string, unknown>>;
  readonly tileById: Map<string, TilesetTile>;
};

/**
 * The implicit root. Everything about it is validated here rather than in
 * `parseTile`, which only routes to it: an implicit root shares nothing with an
 * explicit tile beyond its bounding volume and transform.
 */
const parseImplicitRootTile = (
  raw: Record<string, unknown>,
  path: string,
  id: string,
  parentTransform: readonly number[],
  inheritedRefine: TilesetRefinement | undefined,
  depth: number,
  context: ParseContext,
): TilesetTile => {
  if (depth !== 0) {
    throw new TilesetValidationError(
      `${path}.implicitTiling`,
      "implicit tiling is only allowed on the root",
    );
  }
  if ("contents" in raw) {
    throw new TilesetUnsupportedError("contents", `${path}.contents`);
  }
  const refine = tileRefine(raw.refine, inheritedRefine, path + ".refine");
  if (refine !== "replace") {
    throw new TilesetValidationError(`${path}.refine`, 'expected "REPLACE"');
  }
  if (raw.children !== undefined) {
    throw new TilesetValidationError(
      `${path}.children`,
      "explicit children are not allowed on an implicit root",
    );
  }
  if (raw.content === undefined) {
    throw new TilesetValidationError(
      `${path}.content`,
      "implicit roots require one content URI template",
    );
  }
  const content = objectAt(raw.content, `${path}.content`);
  if ("url" in content) {
    throw new TilesetUnsupportedError("content.url", `${path}.content.url`);
  }
  const contentPath = `${path}.content.uri`;
  const contentValue = content.uri;
  const contentExtension =
    typeof contentValue === "string" &&
    contentValue.toLowerCase().endsWith(".gltf")
      ? ".gltf"
      : ".glb";
  const contentTemplate = implicitTemplate(
    contentValue,
    contentPath,
    contentExtension,
  );
  const implicit = objectAt(raw.implicitTiling, `${path}.implicitTiling`);
  if (implicit.subdivisionScheme === "OCTREE") {
    throw new TilesetUnsupportedError(
      "implicitTiling.OCTREE",
      path + ".implicitTiling.subdivisionScheme",
    );
  }
  if (implicit.subdivisionScheme !== "QUADTREE") {
    throw new TilesetValidationError(
      path + ".implicitTiling.subdivisionScheme",
      'expected "QUADTREE" or "OCTREE"',
    );
  }
  const subtreeLevels = integerAtLeast(
    implicit.subtreeLevels,
    1,
    `${path}.implicitTiling.subtreeLevels`,
  );
  if (subtreeLevels !== 4) {
    throw new TilesetValidationError(
      `${path}.implicitTiling.subtreeLevels`,
      "expected 4 for the supported producer profile",
    );
  }
  const availableLevels = integerAtLeast(
    implicit.availableLevels,
    1,
    `${path}.implicitTiling.availableLevels`,
  );
  // Tile IDs use 32-bit bitwise quadrant extraction. Levels 0..30 keep
  // coordinates nonnegative and exactly representable throughout traversal.
  if (availableLevels > 31) {
    throw new TilesetValidationError(
      `${path}.implicitTiling.availableLevels`,
      "expected at most 31 for the supported producer profile",
    );
  }
  const subtrees = objectAt(
    implicit.subtrees,
    `${path}.implicitTiling.subtrees`,
  );
  if ("url" in subtrees) {
    throw new TilesetUnsupportedError(
      "implicitTiling.subtrees.url",
      `${path}.implicitTiling.subtrees.url`,
    );
  }
  const subtreeTemplate = implicitTemplate(
    subtrees.uri,
    `${path}.implicitTiling.subtrees.uri`,
    ".subtree",
  );
  const transform = affineMatrix(raw.transform, `${path}.transform`);
  const worldTransform = placedTransform(
    parentTransform,
    transform,
    path + ".transform",
  );
  const descriptor: TilesetImplicitTiling = Object.freeze({
    subdivisionScheme: "QUADTREE",
    subtreeLevels,
    availableLevels,
    subtreeUriTemplate: subtreeTemplate,
    contentUriTemplate: contentTemplate,
    metadataSchema:
      context.metadataSchema ??
      (() => {
        throw new TilesetValidationError(
          "schema",
          "implicit tilesets require an inline metadata schema",
        );
      })(),
  });
  const parsed: TilesetTile = Object.freeze({
    id,
    geometricError: finiteAtLeastZero(
      raw.geometricError,
      `${path}.geometricError`,
    ),
    boundingVolume: boundingVolume(
      raw.boundingVolume,
      `${path}.boundingVolume`,
    ),
    transform,
    worldTransform,
    refine,
    contents: Object.freeze([]),
    ...(raw.viewerRequestVolume === undefined
      ? {}
      : {
          viewerRequestVolume: boundingVolume(
            raw.viewerRequestVolume,
            path + ".viewerRequestVolume",
          ),
        }),
    children: Object.freeze([]),
    implicitTiling: descriptor,
    implicitAddress: Object.freeze({ level: 0, x: 0, y: 0 }),
  });
  context.tileById.set(id, parsed);
  return parsed;
};

const parseTile = (
  value: unknown,
  path: string,
  id: string,
  parentTransform: readonly number[],
  inheritedRefine: TilesetRefinement | undefined,
  depth: number,
  context: ParseContext,
): TilesetTile => {
  if (depth > MAX_TILESET_TREE_DEPTH) {
    throw new TilesetValidationError(
      path,
      `tile depth exceeds ${MAX_TILESET_TREE_DEPTH}`,
    );
  }
  if (context.tileById.size >= MAX_TILESET_TILES) {
    throw new TilesetValidationError(
      path,
      `document exceeds ${MAX_TILESET_TILES} tiles`,
    );
  }
  const raw = objectAt(value, path);
  if ("implicitTiling" in raw) {
    return parseImplicitRootTile(
      raw,
      path,
      id,
      parentTransform,
      inheritedRefine,
      depth,
      context,
    );
  }
  const refine = tileRefine(raw.refine, inheritedRefine, path + ".refine");
  const transform = affineMatrix(raw.transform, path + ".transform");
  const worldTransform = placedTransform(
    parentTransform,
    transform,
    path + ".transform",
  );
  const contents = tileContents(raw, path, context.asset.version);

  if (raw.children !== undefined && !Array.isArray(raw.children)) {
    throw new TilesetValidationError(`${path}.children`, "expected an array");
  }
  const childrenRaw = (raw.children ?? []) as unknown[];
  if (childrenRaw.length > MAX_TILESET_CHILDREN) {
    throw new TilesetValidationError(
      `${path}.children`,
      `tile exceeds ${MAX_TILESET_CHILDREN} children`,
    );
  }
  const children: TilesetTile[] = [];
  const parsed: TilesetTile = {
    id,
    geometricError: finiteAtLeastZero(
      raw.geometricError,
      `${path}.geometricError`,
    ),
    boundingVolume: boundingVolume(
      raw.boundingVolume,
      `${path}.boundingVolume`,
    ),
    transform,
    worldTransform,
    refine,
    contents,
    ...(raw.viewerRequestVolume === undefined
      ? {}
      : {
          viewerRequestVolume: boundingVolume(
            raw.viewerRequestVolume,
            path + ".viewerRequestVolume",
          ),
        }),
    children,
  };
  context.tileById.set(id, parsed);
  for (let index = 0; index < childrenRaw.length; index += 1) {
    children.push(
      parseTile(
        childrenRaw[index],
        `${path}.children[${index}]`,
        `${id}/${index}`,
        worldTransform,
        refine,
        depth + 1,
        context,
      ),
    );
  }
  Object.freeze(children);
  return Object.freeze(parsed);
};

export type ParseTilesetOptions = {
  readonly documentUrl: string;
  readonly idPrefix?: string;
  readonly parentTransform?: readonly number[];
  readonly inheritedRefine?: TilesetRefinement;
};

export const parseTileset = (
  value: unknown,
  options: ParseTilesetOptions,
): TilesetSource => {
  const raw = objectAt(value, "tileset");
  const rawAsset = objectAt(raw.asset, "asset");
  const { version, copyright } = rawAsset;
  if (version !== "1.0" && version !== "1.1") {
    throw new TilesetValidationError(
      "asset.version",
      'expected "1.0" or "1.1"',
    );
  }
  const gltfUpAxis =
    rawAsset.gltfUpAxis === undefined ? "Y" : rawAsset.gltfUpAxis;
  if (gltfUpAxis !== "X" && gltfUpAxis !== "Y" && gltfUpAxis !== "Z") {
    throw new TilesetValidationError(
      "asset.gltfUpAxis",
      'expected "X", "Y", or "Z"',
    );
  }
  if (copyright !== undefined && typeof copyright !== "string") {
    throw new TilesetValidationError("asset.copyright", "expected a string");
  }
  const asset: TilesetAsset = Object.freeze({
    version,
    gltfUpAxis,
    ...(copyright === undefined ? {} : { copyright }),
  });
  finiteAtLeastZero(raw.geometricError, "geometricError");
  if (raw.root === undefined) {
    throw new TilesetValidationError("root", "expected an object");
  }
  const context: ParseContext = {
    asset,
    ...(raw.schema === undefined
      ? {}
      : { metadataSchema: objectAt(raw.schema, "schema") }),
    tileById: new Map(),
  };
  const parentTransform =
    options.parentTransform === undefined
      ? IDENTITY
      : Object.freeze([...options.parentTransform]);
  const root = parseTile(
    raw.root,
    "root",
    options.idPrefix ?? "root",
    parentTransform,
    options.inheritedRefine,
    0,
    context,
  );
  return Object.freeze({ asset, root, tileById: context.tileById });
};

export const loadTileset = async (
  options: LoadTilesetOptions,
): Promise<TilesetSource> => {
  const url = tilesetDocumentUrl(options.endpoint);
  const policy = createTilesetRequestPolicy(url, options);
  let response: TilesetFetchResponse;
  try {
    response = await fetchTilesetRequest<TilesetFetchResponse>(
      policy,
      url,
      options.fetch ?? globalThis.fetch,
      options.signal,
    );
  } catch (error) {
    if (!(error instanceof TilesetRequestError) || error.kind !== "network")
      throw error;
    throw new TilesetFetchError("network request failed");
  }
  if (!response.ok) {
    if (response.body) await response.body.cancel().catch(() => {});
    throw new TilesetFetchError("HTTP " + response.status, response.status);
  }

  let document: unknown;
  try {
    document = response.arrayBuffer
      ? parseTilesetDocument(
          await readTilesetDocumentBytes(
            response as BufferedResponse,
            options.signal,
            options.memory,
          ),
        )
      : await response.json();
  } catch (error) {
    if (error instanceof TilesetValidationError) throw error;
    if (options.signal?.aborted)
      throw new DOMException("3D Tiles request aborted", "AbortError");
    throw new TilesetFetchError("response is not valid JSON");
  }
  const parsed = parseTileset(document, { documentUrl: url });
  options.memory?.resize(
    Math.max(options.memory.bytes(), parsed.tileById.size * 2048),
  );
  return parsed;
};
