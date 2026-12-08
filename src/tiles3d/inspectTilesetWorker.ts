import {
  REQUIRED_EXTENSION_ALLOWLIST,
  SUPPORTED_OPTIONAL_GLTF_EXTENSIONS,
} from "./decode/supportedGltfExtensions";
import {
  binaryTileType,
  glbHeader,
  MAX_INSPECTION_PREFIX,
  readContentPrefix,
  type BinaryTileType,
  type ContentPrefix,
} from "./inspectionContent";
import {
  MAX_TILESET_CHILDREN,
  MAX_TILESET_TILES,
  MAX_TILESET_TREE_DEPTH,
} from "./tilesetLimits";
import {
  parseTilesetDocument,
  readTilesetDocumentBytes,
  resolveTilesetContentUri,
  TilesetValidationError,
} from "./tilesetSource";

export type TilesetContentKind =
  | BinaryTileType
  | "gltf"
  | "external-tileset"
  | "unknown";

type Refinement = "ADD" | "REPLACE";
type Scheme = "QUADTREE" | "OCTREE";

export type TilesetInspection = {
  readonly version: string;
  readonly sampledContents: readonly {
    readonly path: string;
    readonly type: TilesetContentKind;
  }[];
  readonly refinementModes: readonly Refinement[];
  readonly tilingSchemes: readonly Scheme[];
  readonly gltfExtensionsRequired: readonly string[];
  readonly gltfExtensionsUsed: readonly string[];
  readonly unsupported: readonly {
    readonly feature: string;
    readonly path: string;
  }[];
  readonly truncated: boolean;
};

const SAMPLE_DEPTH = 5;
const SAMPLE_LIMIT = 16;
const EXTENSION_LIMIT = 256;

type DocumentRecord = Record<string, unknown>;
type Finding = (feature: string, path: string) => void;
type Reference = { readonly path: string; readonly url: URL };

const objectAt = (value: unknown, path: string): DocumentRecord => {
  if (!value || Array.isArray(value) || typeof value !== "object") {
    throw new TilesetValidationError(path, "expected an object");
  }
  return value as DocumentRecord;
};

const versionOf = (value: unknown, path: string): string => {
  const { version } = objectAt(value, path);
  if (typeof version !== "string" || !/^\d{1,4}\.\d{1,4}$/u.test(version))
    throw new TilesetValidationError(
      `${path}.version`,
      "expected a version number",
    );
  return version;
};

const httpUrl = (value: string, path: string, parent?: URL): URL => {
  let url: URL;
  try {
    url = new URL(value, parent);
  } catch {
    throw new TilesetValidationError(path, "expected an HTTP(S) URL");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  ) {
    throw new TilesetValidationError(
      path,
      "expected an HTTP(S) URL without embedded credentials",
    );
  }
  url.hash = "";
  return url;
};

const request = async (
  url: URL,
  headers?: Readonly<Record<string, string>>,
): Promise<Response | undefined> => {
  const response = await fetch(url, {
    credentials: "omit",
    redirect: "error",
    referrerPolicy: "no-referrer",
    headers,
  }).catch(() => undefined);
  if (response?.ok) return response;
  void response?.body?.cancel().catch(() => {});
};

const jsonObject = (
  bytes: Uint8Array,
  path: string,
  padded = false,
): DocumentRecord => {
  let value: unknown;
  try {
    let end = bytes.byteLength;
    if (padded) {
      while (end > 0 && (bytes[end - 1] === 0 || bytes[end - 1] === 0x20)) {
        end -= 1;
      }
    }
    value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end)),
    );
  } catch {
    throw new TilesetValidationError(path, "invalid content JSON");
  }
  return objectAt(value, path);
};

const looksLikeJson = (bytes: Uint8Array): boolean => {
  let first =
    bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  while ([9, 10, 13, 32].includes(bytes[first] ?? 0)) first += 1;
  return bytes[first] === 0x7b;
};

type ContentSample = {
  readonly type: TilesetContentKind;
  readonly gltf?: DocumentRecord;
  readonly incomplete?: boolean;
};

const sampleGlb = (
  prefix: ContentPrefix,
  path: string,
  add: Finding,
): ContentSample => {
  const { bytes, complete, resourceBytes } = prefix;
  const header = glbHeader(bytes, path, resourceBytes);
  if (!header) {
    if (complete)
      throw new TilesetValidationError(path, "truncated GLB header");
    return { type: "glb", incomplete: true };
  }
  if (header.version !== 2) {
    add(`GLB version ${header.version}`, path);
    return { type: "glb" };
  }
  const end = header.jsonEnd!;
  if (end > bytes.length) {
    if (complete)
      throw new TilesetValidationError(path, "truncated GLB JSON chunk");
    return { type: "glb", incomplete: true };
  }
  return { type: "glb", gltf: jsonObject(bytes.subarray(20, end), path, true) };
};

const sampleBinary = (
  type: Exclude<BinaryTileType, "glb">,
  prefix: ContentPrefix,
  path: string,
  add: Finding,
): ContentSample => {
  const { bytes, complete, resourceBytes } = prefix;
  const minimum =
    type === "subtree" ? 24 : type === "cmpt" ? 16 : type === "gzip" ? 10 : 12;
  if (bytes.length < minimum) {
    if (complete)
      throw new TilesetValidationError(path, `truncated ${type} header`);
    return { type, incomplete: true };
  }
  if (type !== "gzip" && type !== "subtree") {
    const size = new DataView(
      bytes.buffer,
      bytes.byteOffset,
      bytes.byteLength,
    ).getUint32(8, true);
    if (
      size < minimum ||
      (resourceBytes !== undefined && resourceBytes !== size)
    ) {
      throw new TilesetValidationError(path, `invalid ${type} declared length`);
    }
  }
  add(type, path);
  return { type };
};

const inspectContent = (
  prefix: ContentPrefix,
  path: string,
  add: Finding,
): ContentSample => {
  const { bytes, complete } = prefix;
  const binary = binaryTileType(bytes);
  if (binary === "glb") return sampleGlb(prefix, path, add);
  if (binary !== undefined) return sampleBinary(binary, prefix, path, add);
  if (!complete) return { type: "unknown", incomplete: true };
  if (looksLikeJson(bytes)) {
    const document = jsonObject(bytes, path);
    if ("root" in document) {
      versionOf(document.asset, `${path}.asset`);
      objectAt(document.root, `${path}.root`);
      add("external tileset", path);
      return { type: "external-tileset" };
    }
    return { type: "gltf", gltf: document };
  }
  add("unknown content format", path);
  return { type: "unknown" };
};

const collectExtensions = (
  value: unknown,
  path: string,
  output: Set<string>,
  supported: ReadonlySet<string>,
  add: Finding,
): void => {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > EXTENSION_LIMIT) {
    throw new TilesetValidationError(
      path,
      `expected at most ${EXTENSION_LIMIT} extension names`,
    );
  }
  for (const name of value) {
    if (typeof name !== "string" || !/^[A-Za-z0-9_]{1,128}$/u.test(name)) {
      throw new TilesetValidationError(path, "invalid glTF extension name");
    }
    output.add(name);
    if (output.size > EXTENSION_LIMIT)
      throw new TilesetValidationError(
        path,
        `exceeds ${EXTENSION_LIMIT} distinct extension names`,
      );
    if (!supported.has(name)) add(name, path);
  }
};

const hasProfileContentExtension = (uri: string): boolean => {
  let decoded = uri;
  try {
    for (let pass = 0; pass < 4; pass += 1) {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    }
  } catch {
    return false;
  }
  return /\.gl(?:b|tf)$/iu.test(decoded.split(/[?#]/u, 1)[0]!);
};

const scanTiles = (root: unknown, documentUrl: URL, add: Finding) => {
  const endpoint = new URL(".", documentUrl).href;
  const tiles = [{ value: root, path: "root", depth: 0 }];
  const references: Reference[] = [];
  const refinementModes = new Set<Refinement>();
  const tilingSchemes = new Set<Scheme>();
  let truncated = false;

  const addReference = (
    value: unknown,
    path: string,
    depth: number,
    implicit: boolean,
  ) => {
    const content = objectAt(value, path);
    const key =
      content.uri === undefined && content.url !== undefined ? "url" : "uri";
    const uri = content[key];
    const uriPath = `${path}.${key}`;
    if (typeof uri !== "string" || !uri.trim()) {
      throw new TilesetValidationError(
        uriPath,
        "expected a non-empty content URI",
      );
    }
    if (key === "url") add("content.url", uriPath);
    if (!hasProfileContentExtension(uri)) add("content.uri extension", uriPath);
    if (content.boundingVolume !== undefined)
      add("content bounding volume", `${path}.boundingVolume`);
    if (
      implicit ||
      depth > SAMPLE_DEPTH ||
      references.length === SAMPLE_LIMIT
    ) {
      truncated = true;
      return;
    }
    const url = httpUrl(uri, uriPath, documentUrl);
    if (url.origin !== documentUrl.origin) {
      add("another content origin", uriPath);
      truncated = true;
      return;
    }
    try {
      resolveTilesetContentUri(endpoint, uri);
    } catch (error) {
      if (!(error instanceof TilesetValidationError)) throw error;
      add("URI outside the relative same-root profile", uriPath);
    }
    references.push({ path: uriPath, url });
  };

  for (const { value, depth, path } of tiles) {
    if (depth > MAX_TILESET_TREE_DEPTH) {
      throw new TilesetValidationError(
        path,
        `tile depth exceeds ${MAX_TILESET_TREE_DEPTH}`,
      );
    }
    const tile = objectAt(value, path);
    if (tile.refine !== undefined) {
      const refine =
        typeof tile.refine === "string" ? tile.refine.toUpperCase() : "";
      if (refine !== "ADD" && refine !== "REPLACE")
        throw new TilesetValidationError(
          `${path}.refine`,
          "expected ADD or REPLACE",
        );
      if (tile.refine !== "REPLACE") add(`refine ${refine}`, `${path}.refine`);
      refinementModes.add(refine);
    }
    if (tile.viewerRequestVolume !== undefined)
      add("viewerRequestVolume", `${path}.viewerRequestVolume`);
    const implicit = tile.implicitTiling !== undefined;
    if (implicit) {
      const tilingPath = `${path}.implicitTiling`;
      const tiling = objectAt(tile.implicitTiling, tilingPath);
      const scheme = tiling.subdivisionScheme;
      if (scheme !== "QUADTREE" && scheme !== "OCTREE") {
        throw new TilesetValidationError(
          `${tilingPath}.subdivisionScheme`,
          "expected QUADTREE or OCTREE",
        );
      }
      tilingSchemes.add(scheme);
      if (scheme === "OCTREE") add(scheme, `${tilingPath}.subdivisionScheme`);
      if (depth !== 0) add("implicit tiling below the root", tilingPath);
      if (tiling.subtreeLevels !== 4)
        add(
          "implicit subtreeLevels other than 4",
          `${tilingPath}.subtreeLevels`,
        );
      if (
        typeof tiling.availableLevels === "number" &&
        tiling.availableLevels > 31
      )
        add(
          "implicit availableLevels above 31",
          `${tilingPath}.availableLevels`,
        );
    }
    if (tile.content !== undefined)
      addReference(tile.content, `${path}.content`, depth, implicit);
    if (tile.contents !== undefined) {
      const contents = tile.contents;
      if (!Array.isArray(contents))
        throw new TilesetValidationError(
          `${path}.contents`,
          "expected an array",
        );
      add("multiple contents", `${path}.contents`);
      for (const [index, content] of contents.entries()) {
        addReference(content, `${path}.contents[${index}]`, depth, implicit);
      }
    }
    if (tile.children === undefined) continue;
    const children = tile.children;
    const childrenPath = `${path}.children`;
    if (!Array.isArray(children))
      throw new TilesetValidationError(childrenPath, "expected an array");
    if (children.length > MAX_TILESET_CHILDREN)
      throw new TilesetValidationError(
        childrenPath,
        `children exceed ${MAX_TILESET_CHILDREN}`,
      );
    if (tiles.length + children.length > MAX_TILESET_TILES)
      throw new TilesetValidationError(
        childrenPath,
        `tile count exceeds ${MAX_TILESET_TILES}`,
      );
    for (const [index, child] of children.entries()) {
      tiles.push({
        value: child,
        path: `${childrenPath}[${index}]`,
        depth: depth + 1,
      });
    }
  }
  return { references, refinementModes, tilingSchemes, truncated };
};

export const inspectTilesetInWorker = async (
  href: string,
): Promise<TilesetInspection> => {
  const url = httpUrl(href, "url");
  const response = await request(url);
  if (!response || response.status === 206) {
    void response?.body?.cancel().catch(() => {});
    throw new TilesetValidationError(
      "tileset",
      "could not fetch a complete tileset document",
    );
  }
  const raw = parseTilesetDocument(await readTilesetDocumentBytes(response));
  const document = objectAt(raw, "tileset");
  const version = versionOf(document.asset, "asset");
  const findings = new Map<string, string>();
  const add: Finding = (feature, path) => {
    if (!findings.has(feature)) findings.set(feature, path);
  };
  if (version !== "1.1") add(`3D Tiles version ${version}`, "asset.version");
  if (objectAt(document.asset, "asset").gltfUpAxis !== undefined)
    add("asset.gltfUpAxis", "asset.gltfUpAxis");
  const tree = scanTiles(document.root, url, add);
  const required = new Set<string>();
  const used = new Set<string>();
  const sampledContents: { path: string; type: TilesetContentKind }[] = [];
  let truncated = tree.truncated;
  for (const reference of tree.references) {
    const { path } = reference;
    // Content-Range is unavailable to cross-origin callers unless exposed.
    const range =
      reference.url.origin === globalThis.location?.origin
        ? { Range: `bytes=0-${MAX_INSPECTION_PREFIX - 1}` }
        : undefined;
    const response = await request(reference.url, range);
    if (!response) {
      truncated = true;
      continue;
    }
    const sample = inspectContent(
      await readContentPrefix(response, path),
      path,
      add,
    );
    sampledContents.push({ path, type: sample.type });
    truncated ||= sample.incomplete === true;
    if (!sample.gltf) continue;
    const gltfVersion = versionOf(sample.gltf.asset, `${path}.asset`);
    if (gltfVersion !== "2.0")
      add(`glTF version ${gltfVersion}`, `${path}.asset.version`);
    collectExtensions(
      sample.gltf.extensionsRequired,
      `${path}.extensionsRequired`,
      required,
      REQUIRED_EXTENSION_ALLOWLIST,
      add,
    );
    collectExtensions(
      sample.gltf.extensionsUsed,
      `${path}.extensionsUsed`,
      used,
      SUPPORTED_OPTIONAL_GLTF_EXTENSIONS,
      add,
    );
  }
  return {
    version,
    sampledContents,
    refinementModes: [...tree.refinementModes].sort(),
    tilingSchemes: [...tree.tilingSchemes].sort(),
    gltfExtensionsRequired: [...required].sort(),
    gltfExtensionsUsed: [...used].sort(),
    unsupported: [...findings].map(([feature, path]) => ({ feature, path })),
    truncated,
  };
};
