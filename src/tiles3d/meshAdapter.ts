import type { TileSubmissionOutcome } from "./contentAdapter";
/** vtk.js-only realization of renderer-neutral decoded mesh tiles. */

import vtkDataArray from "@kitware/vtk.js/Common/Core/DataArray";
import vtkPolyData, {
  type vtkPolyData as VtkPolyData,
} from "@kitware/vtk.js/Common/DataModel/PolyData";
import vtkActor, {
  type vtkActor as VtkActor,
} from "@kitware/vtk.js/Rendering/Core/Actor";
import vtkMapper, {
  type vtkMapper as VtkMapper,
} from "@kitware/vtk.js/Rendering/Core/Mapper";
import vtkTexture, {
  type vtkTexture as VtkTexture,
  type TextureSampler,
} from "@kitware/vtk.js/Rendering/Core/Texture";

import {
  type Submission,
  type SubmissionScheduler,
} from "../core/submissionScheduler";
import { IDENTITY, translatedMatrix, type Mat16 } from "../core/mat4";
import { safeCall } from "../core/observers";
import {
  ResourcePolicyError,
  type MemoryOwner,
  type MemoryLease,
} from "../core/memoryResources";
import { buildTransferList } from "./decode/transfer";
import type {
  DecodedMeshPrimitive,
  DecodedTexture,
  DecodedMeshTileContent,
} from "./decode";
import {
  triangleCount,
  vertexAt,
  type PickAlphaTexture,
  type SubmittedMeshPrimitive,
  type SubmittedMeshTile,
} from "./meshPicking";

type OpenGLRenderWindow = {
  getContext(): WebGL2RenderingContext | null;
  getGraphicsResourceGeneration(): number;
  preparePolygonalGeometry(
    renderer: unknown,
    actor: unknown,
  ): { bytes: number; release(): void };
};

export type MeshAdapterOptions = {
  readonly renderer: {
    addActor(actor: unknown): void;
    removeActor(actor: unknown): void;
  };
  readonly scheduleRender: () => void;
  readonly backend?: "webgpu";
  /** Fraction of diffuse illumination supplied by uniform ambient light on lit meshes. */
  readonly ambientLightFraction?: number;
  /** Optional owning view for pre-uploading new triangle vertex/index chunks.
   * Material textures and recovery of resident mesh buffers use VTK's render path.
   */
  readonly getOpenGLRenderWindow?: () => OpenGLRenderWindow | null | undefined;
  /** Physical renderer behind any per-layer wrappers. */
  readonly realizationRenderer?: MeshAdapterOptions["renderer"];
  readonly submissions: SubmissionScheduler;
  readonly visible?: boolean;
  readonly onError?: (error: unknown) => void;
  readonly memory?: MemoryOwner;
  /** Composite content retires replacements after its complete presentation is accepted. */
  readonly retainReplacements?: boolean;
};

export type MeshAdapterStats = {
  readonly workRevision: number;
  readonly pendingTiles: number;
  readonly pendingJobs: number;
  readonly submittedTiles: number;
  /** Current submitted tile ids, bounded by the member residency allowance. */
  readonly submittedTileIds: readonly string[];
  readonly submittedPrimitives: number;
  /** Exact VTK actors currently submitted after primitive chunking. */
  readonly submittedActors: number;
  readonly pooledTiles: number;
  /**
   * Cumulative typed-array bytes successfully accepted by VTK geometry
   * setters since this adapter was created. Actor reuse does not increment it.
   */
  readonly logicalGeometryUploadBytes: number;
  /** Buffer bytes realized on the owning view during submission. */
  readonly gpuGeometryUploadBytes: number;
  /**
   * Cumulative compressed mip/RGBA bytes successfully accepted by vtkTexture
   * payload setters. This is the logical upload payload, not driver telemetry.
   */
  readonly logicalTextureUploadBytes: number;
  readonly logicalUploadBytes: number;
  readonly residentGeometryBytes: number;
  /** Texture bytes attached to submitted tiles, excluding reusable pool entries. */
  readonly submittedTextureBytes: number;
  /** Texture bytes retained only for reuse by the fallback pool. */
  readonly pooledTextureBytes: number;
  readonly residentTextureBytes: number;
  readonly residentBytes: number;
  readonly resourceCeilingBytes: number;
  readonly drawnTiles: number;
  /** Current drawn tile ids, used by public refinement diagnostics. */
  readonly drawnTileIds: readonly string[];
  readonly drawnPrimitives: number;
  /** Exact visible VTK actor count after primitive chunking. */
  readonly drawnActors: number;
  /** Texture bytes backing the currently drawn tile set. */
  readonly drawnTextureBytes: number;
  readonly drawnTriangles: number;
  readonly visible: boolean;
  readonly textureRepresentation: "none" | "compressed" | "rgba" | "mixed";
  readonly textureFormats: readonly string[];
};

export type MeshTileState = "absent" | "queued" | "submitted" | "failed";
export type MeshAdapter = {
  resourcePlan(content: DecodedMeshTileContent): {
    rendererBytes: number;
    cpuBytes: number;
  };
  resourceLeases(ids: readonly string[]): readonly MemoryLease[];
  estimateTileBytes(content: DecodedMeshTileContent): number;
  requiredBytes(): number;
  clearRequiredBytes(): void;
  trimReuse(): void;
  submitTile(
    id: string,
    content: DecodedMeshTileContent,
    onSubmitted?: () => void,
    replacementIds?: readonly string[],
  ): TileSubmissionOutcome;
  submitTileGroup(
    entries: readonly {
      readonly id: string;
      readonly content: DecodedMeshTileContent;
      readonly onSubmitted?: () => void;
    }[],
    replacementIds: readonly string[],
    reservations?: readonly MemoryLease[],
  ): TileSubmissionOutcome;
  cancelTile(id: string): boolean;
  retireTile(id: string): boolean;
  setDrawnTiles(ids: readonly string[]): void;
  setBaseMatrix(matrix: Mat16 | null): void;
  setVisible(visible: boolean): void;
  /** Returns queued tile ids canceled to honor the smaller reservation cap. */
  setResourceCeilingBytes(bytes: number): readonly string[];
  /** Retire every queued/submitted tile, including currently hidden fallbacks. */
  clearTiles(): void;
  tileState(id: string): MeshTileState;
  /** Restore retained resources without fetching or decoding their payload again. */
  restoreTile(id: string): "restored" | "absent" | "failed";
  /** All admitted resources, including fallbacks not in the drawn frontier. */
  submittedTileIds(): readonly string[];
  /**
   * Changes on every change to the admitted set, and only then.
   *
   * Lets a caller index `submittedTileIds()` once and reuse the index across a
   * batch of admissions instead of rescanning per tile.
   */
  submissionRevision(): number;
  /** Drawn geometry used for picking; excludes hidden admitted resources. */
  submittedTiles(): readonly SubmittedMeshTile[];
  /** Admission and memory counters without constructing detailed tile diagnostics. */
  workState(): Pick<
    MeshAdapterStats,
    "workRevision" | "pendingJobs" | "residentBytes"
  >;
  stats(): MeshAdapterStats;
  dispose(): void;
};

type PrimitiveResources = {
  attached: boolean;
  releaseViewResources?: () => void;
  readonly actor: VtkActor;
  readonly mapper: VtkMapper;
  readonly polyData: VtkPolyData;
  /** Exact charged position/index arrays submitted to VTK and used for picks. */
  readonly primitive: SubmittedMeshPrimitive;
};

type TileResources = {
  readonly id: string;
  readonly origin: readonly [number, number, number];
  /** Accumulated from actual geometry inside its submission jobs. */
  bounds?: { min: [number, number, number]; max: [number, number, number] };
  readonly primitiveCount: number;
  readonly primitives: PrimitiveResources[];
  readonly textures: Set<VtkTexture>;
  readonly geometryBytes: number;
  readonly textureBytes: number;
  readonly formats: Set<string>;
  readonly memory?: MemoryLease;
  readonly cpuBuffers: Set<ArrayBuffer>;
  cpuReservedBytes: number;
};

type PendingTile = {
  readonly id: string;
  readonly jobs: Submission[];
  readonly resources: TileResources;
  readonly sourceMemory?: MemoryLease;
  readonly onSubmitted?: () => void;
  readonly replacementIds: readonly string[];
  remainingJobs: number;
  cancelled: boolean;
  ready: boolean;
  finishBarrier?: () => void;
  groupError?: (error: unknown) => void;
  /** The replacement group this entry was admitted with, itself included. */
  group?: readonly PendingTile[];
};

type VtkShaderReplacement = {
  readonly shaderType: "Fragment";
  readonly originalValue: string;
  readonly replacementValue: string;
  readonly replaceAll: false;
  readonly replaceFirst: true;
};

const VTK_LIGHT_IMPLEMENTATION = "//VTK::Light::Impl";

const glslFloat = (value: number): string => {
  if (!Number.isFinite(value)) {
    throw new TypeError("glTF alphaCutoff must be finite");
  }
  const literal = String(value);
  return /[.eE]/u.test(literal) ? literal : `${literal}.0`;
};

const alphaShaderReplacement = (
  material: DecodedMeshPrimitive["material"]["raw"],
): VtkShaderReplacement | undefined => {
  let statement: string;
  if (material.alphaMode === "MASK") {
    // MASK survivors must be opaque, even when the authored alpha is fractional.
    statement = `if (opacity < ${glslFloat(material.alphaCutoff)}) { discard; }\n  opacity = 1.0;`;
  } else if (material.alphaMode === "OPAQUE") {
    // glTF OPAQUE ignores both base-color factor and texture alpha.
    statement = "opacity = 1.0;";
  } else {
    return undefined;
  }
  return {
    shaderType: "Fragment",
    originalValue: VTK_LIGHT_IMPLEMENTATION,
    replacementValue: `${statement}\n  ${VTK_LIGHT_IMPLEMENTATION}`,
    replaceAll: false,
    replaceFirst: true,
  };
};

const rgbaAlphaIsUniform = (
  texture: Extract<DecodedTexture, { kind: "rgba" }>,
): boolean => {
  const first = texture.rgba[3];
  for (let index = 7; index < texture.rgba.length; index += 4) {
    if (texture.rgba[index] !== first) return false;
  }
  return true;
};

const hasExactCpuAlphaSampler = (
  texture: Extract<DecodedTexture, { kind: "rgba" }>,
): boolean => {
  const { magFilter, minFilter } = texture.sampler;
  return (
    ((minFilter === 9728 || minFilter === 9729) && minFilter === magFilter) ||
    // Uniform alpha is exact even when mip selection is unknowable.
    rgbaAlphaIsUniform(texture)
  );
};

const VTK_MIN_FILTERS = {
  9728: "nearest",
  9729: "linear",
  9984: "nearest-mipmap-nearest",
  9985: "linear-mipmap-nearest",
  9986: "nearest-mipmap-linear",
  9987: "linear-mipmap-linear",
} as const;

const VTK_WRAP_MODES = {
  33071: "clamp-to-edge",
  33648: "mirrored-repeat",
  10497: "repeat",
} as const;

const vtkSampler = (sampler: DecodedTexture["sampler"]): TextureSampler => ({
  magFilter: sampler.magFilter === 9728 ? "nearest" : "linear",
  minFilter: VTK_MIN_FILTERS[sampler.minFilter],
  wrapS: VTK_WRAP_MODES[sampler.wrapS],
  wrapT: VTK_WRAP_MODES[sampler.wrapT],
});

/** Attribute arrays submitted to VTK plus its `[3, i0, i1, i2]` cells. */
const wholeGeometryBytes = (primitive: DecodedMeshPrimitive): number =>
  triangleCount(primitive) * 4 * Uint32Array.BYTES_PER_ELEMENT +
  primitive.positions.byteLength +
  (primitive.normals?.byteLength ?? 0) +
  (primitive.colors?.byteLength ?? 0) +
  (primitive.uvs?.byteLength ?? 0);

/** Compacted chunks own only the vertices named by their triangle interval. */
const retainedGeometryBytes = (
  primitive: DecodedMeshPrimitive,
  maxJobBytes: number,
): number =>
  splits(primitive, maxJobBytes)
    ? triangleCount(primitive) * bytesPerTriangle(primitive)
    : wholeGeometryBytes(primitive);

type RgbaTexture = Extract<DecodedTexture, { kind: "rgba" }>;

type RealizationPlan = {
  readonly geometryBytes: number;
  readonly textureBytes: number;
  readonly textures: ReadonlySet<DecodedTexture>;
  readonly formats: Set<string>;
  readonly alphaSources: ReadonlySet<RgbaTexture>;
};

const textureByteLength = (texture: DecodedTexture): number =>
  texture.kind === "compressed"
    ? texture.levels.reduce((sum, level) => sum + level.data.byteLength, 0)
    : texture.rgba.byteLength;

/** Shared textures are analyzed once within this synchronous admission. */
const realizationPlan = (
  content: DecodedMeshTileContent,
  maxJobBytes: number,
): RealizationPlan => {
  const textures = new Set<DecodedTexture>();
  const formats = new Set<string>();
  const evaluatedAlpha = new Set<RgbaTexture>();
  const alphaSources = new Set<RgbaTexture>();
  let geometryBytes = 0;
  let textureBytes = 0;
  for (const primitive of content.primitives) {
    geometryBytes += retainedGeometryBytes(primitive, maxJobBytes);
    const texture = primitive.material.baseColorTexture;
    if (!texture) continue;
    if (!textures.has(texture)) {
      textures.add(texture);
      textureBytes += textureByteLength(texture);
      formats.add(texture.kind === "compressed" ? texture.format : "rgba");
    }
    if (
      primitive.material.raw.alphaMode === "MASK" &&
      primitive.uvs &&
      texture.kind === "rgba" &&
      !evaluatedAlpha.has(texture)
    ) {
      evaluatedAlpha.add(texture);
      if (hasExactCpuAlphaSampler(texture)) {
        alphaSources.add(texture);
        geometryBytes += texture.width * texture.height;
      }
    }
  }
  return { geometryBytes, textureBytes, textures, formats, alphaSources };
};

const includeBounds = (tile: TileResources, positions: Float32Array): void => {
  if (positions.length < 3) return;
  const bounds = (tile.bounds ??= {
    min: [Infinity, Infinity, Infinity],
    max: [-Infinity, -Infinity, -Infinity],
  });
  for (let index = 0; index + 2 < positions.length; index += 3) {
    for (let axis = 0; axis < 3; axis += 1) {
      const value = tile.origin[axis]! + positions[index + axis]!;
      bounds.min[axis] = Math.min(bounds.min[axis]!, value);
      bounds.max[axis] = Math.max(bounds.max[axis]!, value);
    }
  }
};

const cellsFor = (primitive: DecodedMeshPrimitive): Uint32Array => {
  const count = triangleCount(primitive);
  const cells = new Uint32Array(count * 4);
  for (let triangle = 0; triangle < count; triangle += 1) {
    const output = triangle * 4;
    cells[output] = 3;
    for (let corner = 0; corner < 3; corner += 1) {
      cells[output + corner + 1] = vertexAt(primitive, triangle, corner);
    }
  }
  return cells;
};

/** Preserve authored indices only when the complete representation fits a job.
 * A sparse accessor may need compaction even when it names just one triangle.
 */
const splits = (
  primitive: DecodedMeshPrimitive,
  maxJobBytes: number,
): boolean => wholeGeometryBytes(primitive) > maxJobBytes;

const bytesPerTriangle = (primitive: DecodedMeshPrimitive): number =>
  9 * Float32Array.BYTES_PER_ELEMENT +
  (primitive.normals ? 9 * Float32Array.BYTES_PER_ELEMENT : 0) +
  (primitive.colors ? 12 * Float32Array.BYTES_PER_ELEMENT : 0) +
  (primitive.uvs ? 6 * Float32Array.BYTES_PER_ELEMENT : 0) +
  4 * Uint32Array.BYTES_PER_ELEMENT;

/** One attribute of a triangle interval, deindexed: `width` values a corner. */
const gather = (
  source: Float32Array,
  width: number,
  primitive: DecodedMeshPrimitive,
  firstTriangle: number,
  count: number,
): Float32Array => {
  const out = new Float32Array(count * 3 * width);
  for (let triangle = 0; triangle < count; triangle += 1) {
    for (let corner = 0; corner < 3; corner += 1) {
      const vertex = vertexAt(primitive, firstTriangle + triangle, corner);
      const sourceOffset = vertex * width;
      const outputOffset = (triangle * 3 + corner) * width;
      for (let component = 0; component < width; component += 1) {
        out[outputOffset + component] = source[sourceOffset + component]!;
      }
    }
  }
  return out;
};

/** Copy one bounded triangle interval; called only inside its charged job. */
const primitiveChunk = (
  primitive: DecodedMeshPrimitive,
  firstTriangle: number,
  count: number,
): DecodedMeshPrimitive => {
  const chunk = (source: Float32Array, width: number): Float32Array =>
    gather(source, width, primitive, firstTriangle, count);
  const { normals, colors, uvs } = primitive;
  return {
    kind: "mesh",
    positions: chunk(primitive.positions, 3),
    ...(normals ? { normals: chunk(normals, 3) } : {}),
    ...(colors ? { colors: chunk(colors, 4) } : {}),
    ...(uvs ? { uvs: chunk(uvs, 2) } : {}),
    material: primitive.material,
  };
};

const rgbaImageData = (
  texture: Extract<DecodedTexture, { kind: "rgba" }>,
): ImageData => {
  const pixels = new Uint8ClampedArray(
    texture.rgba.buffer as ArrayBuffer,
    texture.rgba.byteOffset,
    texture.rgba.byteLength,
  );
  if (typeof ImageData === "function")
    return new ImageData(pixels, texture.width, texture.height);
  return {
    data: pixels,
    width: texture.width,
    height: texture.height,
  } as ImageData;
};

export const createMeshAdapter = (options: MeshAdapterOptions): MeshAdapter => {
  const ambientLightFraction = options.ambientLightFraction ?? 0;
  if (
    !Number.isFinite(ambientLightFraction) ||
    ambientLightFraction < 0 ||
    ambientLightFraction > 1
  ) {
    throw new RangeError("ambientLightFraction must be between 0 and 1");
  }
  const maxJobBytes = options.submissions.stats().maxBytesPerFrame;
  if (!Number.isFinite(maxJobBytes) || maxJobBytes <= 0) {
    throw new RangeError("maxSubmissionJobBytes must be finite and > 0");
  }
  let visible = options.visible ?? true;
  let baseMatrix: readonly number[] = IDENTITY;
  let resourceCeilingBytes = Number.POSITIVE_INFINITY;
  let requiredBytes = 0;
  let disposed = false;
  let workRevision = 0;
  // Running byte totals rather than a walk per question. Trimming asks how
  // many bytes are held once per evicted pool entry, and the pool is largest
  // exactly when the ceiling has just dropped, so re-summing there would make
  // shedding quadratic. Every mutation of the three maps goes through the
  // helpers below; `admit`/`withdraw` also keep `submissionRevision` an exact
  // record of the admitted set changing.
  const pending = new Map<string, PendingTile>();
  const submitted = new Map<string, TileResources>();
  const pooled = new Map<string, TileResources>();
  type ByteTotal = { geometry: number; texture: number };
  const pendingBytes: ByteTotal = { geometry: 0, texture: 0 };
  const submittedBytes: ByteTotal = { geometry: 0, texture: 0 };
  const pooledBytes: ByteTotal = { geometry: 0, texture: 0 };
  let submissionRevision = 0;
  const tally = (total: ByteTotal, tile: TileResources, sign: 1 | -1): void => {
    total.geometry += sign * tile.geometryBytes;
    total.texture += sign * tile.textureBytes;
  };
  const sumOf = (total: ByteTotal): number => total.geometry + total.texture;
  const admit = (id: string, tile: TileResources): void => {
    submitted.set(id, tile);
    tally(submittedBytes, tile, 1);
    submissionRevision += 1;
  };
  const withdraw = (id: string): TileResources | undefined => {
    const tile = submitted.get(id);
    if (!tile) return undefined;
    submitted.delete(id);
    tally(submittedBytes, tile, -1);
    submissionRevision += 1;
    return tile;
  };
  const pool = (id: string, tile: TileResources): void => {
    pooled.set(id, tile);
    tally(pooledBytes, tile, 1);
  };
  const unpool = (id: string, tile: TileResources): void => {
    pooled.delete(id);
    tally(pooledBytes, tile, -1);
  };
  const holdPending = (entry: PendingTile): void => {
    pending.set(entry.id, entry);
    tally(pendingBytes, entry.resources, 1);
  };
  const dropPending = (entry: PendingTile): void => {
    pending.delete(entry.id);
    tally(pendingBytes, entry.resources, -1);
  };
  const failed = new Set<string>();
  const replacementClaims = new Map<string, string>();
  let drawn = new Set<string>();
  let logicalGeometryUploadBytes = 0;
  let gpuGeometryUploadBytes = 0;
  let logicalTextureUploadBytes = 0;

  const pendingJobs = (): number => {
    let jobs = 0;
    for (const tile of pending.values()) jobs += tile.remainingJobs;
    return jobs;
  };
  const drawnResources = (): TileResources[] =>
    [...drawn]
      .map((id) => submitted.get(id))
      .filter((tile): tile is TileResources => tile !== undefined);

  const setActorState = (
    tile: TileResources,
    entry: PrimitiveResources,
  ): void => {
    entry.actor.setUserMatrix(translatedMatrix(baseMatrix, tile.origin));
    entry.actor.setVisibility(visible && drawn.has(tile.id));
  };

  const release = (tile: TileResources): void => {
    for (const entry of tile.primitives) {
      entry.releaseViewResources?.();
      if (entry.attached) options.renderer.removeActor(entry.actor);
      entry.actor.delete?.();
      entry.mapper.delete?.();
      entry.polyData.delete?.();
    }
    for (const texture of tile.textures) texture.delete?.();
    tile.primitives.length = 0;
    tile.textures.clear();
    tile.memory?.release();
    tile.cpuBuffers.clear();
  };

  const createTexture = (decoded: DecodedTexture): VtkTexture => {
    const texture = vtkTexture.newInstance();
    try {
      texture.setSampler(vtkSampler(decoded.sampler));
      texture.setFlipY(false);
      if (decoded.kind === "compressed") {
        texture.setCompressedData({
          format: decoded.format,
          width: decoded.width,
          height: decoded.height,
          // Deliberately not `colorSpace === "srgb"`. The RGBA fallback path
          // below uploads raw bytes with no sRGB internal format, and the
          // polydata shaders do no output encoding, so requesting sRGB here
          // would decode the same texture differently depending on whether the
          // context supports compression — the same tileset visibly darker on
          // hardware than in a software-GL run. Both paths stay linear until
          // the fork owns a real sRGB workflow end to end.
          srgb: false,
          levels: [...decoded.levels],
        });
      } else {
        texture.setJsImageData(rgbaImageData(decoded));
      }
      logicalTextureUploadBytes += textureByteLength(decoded);
      return texture;
    } catch (error) {
      texture.delete?.();
      throw error;
    }
  };

  const createPrimitive = (
    tile: TileResources,
    primitive: DecodedMeshPrimitive,
    textures: Map<DecodedTexture, VtkTexture>,
    pickAlphaTextures: Map<DecodedTexture, PickAlphaTexture>,
  ): void => {
    let polyData: VtkPolyData | undefined;
    let mapper: VtkMapper | undefined;
    let actor: VtkActor | undefined;
    try {
      polyData = vtkPolyData.newInstance();
      polyData.getPoints().setData(primitive.positions, 3);
      logicalGeometryUploadBytes += primitive.positions.byteLength;
      const cells = cellsFor(primitive);
      polyData.getPolys().setData(cells);
      logicalGeometryUploadBytes += cells.byteLength;
      if (primitive.normals) {
        polyData.getPointData().setNormals(
          vtkDataArray.newInstance({
            name: "Normals",
            values: primitive.normals,
            numberOfComponents: 3,
          }),
        );
        logicalGeometryUploadBytes += primitive.normals.byteLength;
      }
      if (primitive.uvs) {
        polyData.getPointData().setTCoords(
          vtkDataArray.newInstance({
            name: "TCoords",
            values: primitive.uvs,
            numberOfComponents: 2,
          }),
        );
        logicalGeometryUploadBytes += primitive.uvs.byteLength;
      }
      mapper = vtkMapper.newInstance();
      mapper.setInputData(polyData);
      mapper.setStatic?.(true);
      actor = vtkActor.newInstance();
      actor.setMapper(mapper);
      const factor = primitive.material.baseColorFactor;
      const authored = primitive.material.raw;
      const colors = primitive.colors?.map((value, index) =>
        index % 4 === 3 && authored.alphaMode === "OPAQUE"
          ? 1
          : value * factor[index % 4]!,
      );
      if (colors) {
        polyData.getPointData().setScalars(
          vtkDataArray.newInstance({
            name: "Colors",
            values: colors,
            numberOfComponents: 4,
          }),
        );
        mapper.setColorModeToDirectScalars();
        mapper.setScalarVisibility(true);
        logicalGeometryUploadBytes += colors.byteLength;
      }
      actor.getProperty().setLighting(!authored.unlit);
      if (ambientLightFraction > 0 && !authored.unlit) {
        actor.getProperty().setAmbient(ambientLightFraction);
        actor.getProperty().setDiffuse(1 - ambientLightFraction);
      }
      actor.getProperty().setColor(factor[0], factor[1], factor[2]);
      actor
        .getProperty()
        .setOpacity(
          authored.alphaMode === "OPAQUE" || primitive.colors ? 1 : factor[3],
        );
      actor.setForceOpaque(authored.alphaMode !== "BLEND");
      actor.setForceTranslucent(authored.alphaMode === "BLEND");
      if (options.backend === "webgpu") {
        const property = actor.getProperty();
        property.setAlphaMode(
          authored.alphaMode === "MASK"
            ? 1
            : authored.alphaMode === "BLEND"
              ? 2
              : 0,
        );
        property.setAlphaCutoff(authored.alphaCutoff);
      } else {
        const replacement = alphaShaderReplacement(authored);
        if (replacement) {
          mapper.setViewSpecificProperties({
            OpenGL: { ShaderReplacements: [replacement] },
          });
        }
      }
      const decodedTexture = primitive.material.baseColorTexture;
      if (decodedTexture) {
        const texture = textures.get(decodedTexture);
        if (!texture) {
          throw new Error("mesh texture admission did not precede geometry");
        }
        actor.addTexture(texture);
      }
      const pickTexture =
        decodedTexture && primitive.uvs
          ? pickAlphaTextures.get(decodedTexture)
          : undefined;
      const alphaMask: SubmittedMeshPrimitive["alphaMask"] =
        authored.alphaMode === "MASK"
          ? {
              // VTK colors already include the base-color factor.
              factorAlpha: colors ? 1 : factor[3],
              cutoff: authored.alphaCutoff,
              ...(colors ? { vertexColors: colors } : {}),
              ...(decodedTexture && primitive.uvs && !pickTexture
                ? { kind: "unknown" }
                : {
                    kind: "known",
                    ...(pickTexture ? { texture: pickTexture } : {}),
                  }),
            }
          : undefined;
      // Keep only geometry arrays and MASK data needed by submitted picks.
      // Holding the decoded primitive would also retain material metadata and
      // original texture payloads after their CPU-cache entry was evicted.
      const submittedPrimitive: SubmittedMeshPrimitive = {
        positions: primitive.positions,
        ...(primitive.indices ? { indices: primitive.indices } : {}),
        ...(primitive.uvs ? { uvs: primitive.uvs } : {}),
        ...(alphaMask ? { alphaMask } : {}),
      };
      const resources: PrimitiveResources = {
        attached: false,
        actor,
        mapper,
        polyData,
        primitive: submittedPrimitive,
      };
      for (const array of [
        primitive.positions,
        primitive.normals,
        primitive.uvs,
        primitive.indices,
        cells,
        colors,
      ]) {
        if (array?.buffer instanceof ArrayBuffer)
          tile.cpuBuffers.add(array.buffer);
      }
      includeBounds(tile, primitive.positions);
      setActorState(tile, resources);
      const window = options.getOpenGLRenderWindow?.();
      const gl = window?.getContext();
      if (window && gl && !gl.isContextLost()) {
        actor.setVisibility(false);
        options.renderer.addActor(actor);
        resources.attached = true;
        const prepared = window.preparePolygonalGeometry(
          options.realizationRenderer ?? options.renderer,
          actor,
        );
        resources.releaseViewResources = prepared.release;
        gpuGeometryUploadBytes += prepared.bytes;
      }
      tile.primitives.push(resources);
    } catch (error) {
      if (actor && options.getOpenGLRenderWindow)
        options.renderer.removeActor(actor);
      actor?.delete?.();
      mapper?.delete?.();
      polyData?.delete?.();
      throw error;
    }
  };

  const reservedBytes = (): number =>
    sumOf(submittedBytes) + sumOf(pooledBytes) + sumOf(pendingBytes);

  /**
   * Cancel a pending entry, and with it every entry of its replacement group:
   * a group admits all together or not at all, so survivors of a partial
   * cancellation would wait for their cancelled siblings forever. Returns the
   * ids cancelled.
   */
  const cancelPending = (entry: PendingTile): string[] => {
    const cancelled: string[] = [];
    for (const member of entry.group ?? [entry]) {
      if (member.cancelled) continue;
      member.cancelled = true;
      for (const job of member.jobs) job.cancel();
      dropPending(member);
      for (const id of member.replacementIds) {
        if (replacementClaims.get(id) === member.id) {
          replacementClaims.delete(id);
        }
      }
      release(member.resources);
      member.sourceMemory?.release();
      cancelled.push(member.id);
    }
    if (cancelled.length > 0) workRevision += 1;
    return cancelled;
  };

  /**
   * Bytes held once pending entries land. A submitted tile a pending entry
   * replaces is released when that entry is admitted, so its bytes are not
   * charged twice while the replacement uploads.
   */
  const committedBytes = (): number => {
    let replaced = 0;
    for (const id of replacementClaims.keys()) {
      const tile = submitted.get(id);
      if (tile) replaced += tile.geometryBytes + tile.textureBytes;
    }
    return reservedBytes() - replaced;
  };

  const replacementLeases = (ids: readonly string[]): readonly MemoryLease[] =>
    ids.flatMap((id) => {
      const lease = submitted.get(id)?.memory;
      // Pending swap accounting ends at submission, but shared credit stays
      // claimed until every actual successor lease (including composite
      // Gaussian storage) releases it.
      return lease &&
        (!options.memory || options.memory.replacementAvailable(lease))
        ? [lease]
        : [];
    });

  const trimPool = (additionalBytes = 0): void => {
    for (const [id, tile] of pooled) {
      if (reservedBytes() + additionalBytes <= resourceCeilingBytes) return;
      unpool(id, tile);
      release(tile);
    }
  };

  const attach = (tile: TileResources): void => {
    const added: PrimitiveResources[] = [];
    try {
      for (const primitive of tile.primitives) {
        setActorState(tile, primitive);
        if (!primitive.attached) {
          added.push(primitive);
          options.renderer.addActor(primitive.actor);
          primitive.attached = true;
        }
      }
    } catch (error) {
      for (const primitive of added.reverse()) {
        try {
          options.renderer.removeActor(primitive.actor);
          primitive.attached = false;
        } catch {
          // Keep rolling back the remaining actors even if the renderer is hostile.
        }
      }
      for (const primitive of tile.primitives) {
        try {
          primitive.actor.setVisibility(false);
        } catch {
          // Resource deletion below is the final cleanup boundary.
        }
      }
      throw error;
    }
  };

  const admitPending = (entry: PendingTile): void => {
    dropPending(entry);
    entry.sourceMemory?.release();
    admit(entry.id, entry.resources);
    for (const id of entry.replacementIds) {
      if (replacementClaims.get(id) === entry.id) replacementClaims.delete(id);
    }
    workRevision += 1;
  };

  const notifySubmitted = (entry: PendingTile): void => {
    try {
      entry.onSubmitted?.();
    } catch (error) {
      safeCall(() => options.onError?.(error));
    }
  };

  const finish = (entry: PendingTile): void => {
    if (entry.cancelled || disposed || pending.get(entry.id) !== entry) return;
    attach(entry.resources);
    admitPending(entry);
    options.scheduleRender();
    notifySubmitted(entry);
  };

  /** Drop every pending, submitted and pooled tile back to an empty adapter. */
  const clearAll = (): void => {
    for (const entry of pending.values()) cancelPending(entry);
    for (const [id, tile] of submitted) {
      release(tile);
      withdraw(id);
    }
    for (const [id, tile] of pooled) {
      release(tile);
      unpool(id, tile);
    }
    drawn.clear();
    failed.clear();
    replacementClaims.clear();
    workRevision += 1;
    options.scheduleRender();
  };

  const submitTile = (
    id: string,
    content: DecodedMeshTileContent,
    onSubmitted?: () => void,
    replacementIds: readonly string[] = [],
    preapprovedPlan?: RealizationPlan,
    preapprovedMemory?: MemoryLease,
  ): TileSubmissionOutcome => {
    if (disposed || failed.has(id)) return "failed";
    if (pending.has(id) || submitted.has(id)) return "queued";
    if (typeof id !== "string" || id.length === 0)
      throw new TypeError("mesh tile id must be non-empty");
    const restored = api.restoreTile(id);
    if (restored === "failed") return "failed";
    if (restored === "restored") {
      try {
        onSubmitted?.();
      } catch (error) {
        safeCall(() => options.onError?.(error));
      }
      return "queued";
    }
    const plan = preapprovedPlan ?? realizationPlan(content, maxJobBytes);
    const { alphaSources, geometryBytes, textureBytes, formats } = plan;
    trimPool(geometryBytes + textureBytes);
    const normalizedReplacements = [...new Set(replacementIds)].filter(
      (replacementId) =>
        replacementId !== id &&
        submitted.has(replacementId) &&
        !replacementClaims.has(replacementId),
    );
    const replacementBytes = normalizedReplacements.reduce(
      (sum, replacementId) => {
        const tile = submitted.get(replacementId)!;
        return sum + tile.geometryBytes + tile.textureBytes;
      },
      0,
    );
    const peakBytes = reservedBytes() + geometryBytes + textureBytes;
    const finalBytes = peakBytes - replacementBytes;
    if (!preapprovedPlan && finalBytes > resourceCeilingBytes) {
      requiredBytes = Math.max(requiredBytes, finalBytes);
      return {
        status: "blocked",
        refusal: new ResourcePolicyError(
          "renderer",
          finalBytes,
          resourceCeilingBytes,
          false,
          undefined,
          { reason: "configured-limit", finalBytes, peakBytes, wake: "policy" },
        ),
      };
    }
    const oversized = content.primitives.find(
      (primitive) =>
        splits(primitive, maxJobBytes) &&
        bytesPerTriangle(primitive) > maxJobBytes,
    );
    if (oversized) {
      failed.add(id);
      safeCall(() =>
        options.onError?.(
          new Error(
            `one mesh triangle requires ${bytesPerTriangle(oversized)} bytes, exceeding the ${maxJobBytes}-byte submission cap`,
          ),
        ),
      );
      return "failed";
    }
    let resourceMemory = preapprovedMemory;
    let sourceMemory: MemoryLease | undefined;
    try {
      resourceMemory ??= options.memory?.reserveRenderer(
        geometryBytes + textureBytes,
        {
          cpuBytes: geometryBytes,
          replacing: replacementLeases(normalizedReplacements),
        },
      );
      sourceMemory = options.memory?.retain(buildTransferList(content));
    } catch (error) {
      resourceMemory?.release();
      if (!(error instanceof ResourcePolicyError)) throw error;
      requiredBytes = Math.max(
        requiredBytes,
        reservedBytes() + geometryBytes + textureBytes - replacementBytes,
      );
      return { status: "blocked", refusal: error };
    }
    const resources: TileResources = {
      id,
      origin: [...content.origin],
      primitiveCount: content.primitives.length,
      primitives: [],
      textures: new Set(),
      geometryBytes,
      textureBytes,
      formats,
      memory: resourceMemory,
      cpuBuffers: new Set(),
      cpuReservedBytes: geometryBytes,
    };
    const entry: PendingTile = {
      id,
      jobs: [],
      resources,
      sourceMemory,
      replacementIds: normalizedReplacements,
      remainingJobs: 0,
      cancelled: false,
      ready: false,
      ...(onSubmitted ? { onSubmitted } : {}),
    };
    holdPending(entry);
    for (const replacementId of normalizedReplacements)
      replacementClaims.set(replacementId, id);
    const textures = new Map<DecodedTexture, VtkTexture>();
    const pickAlphaTextures = new Map<DecodedTexture, PickAlphaTexture>();
    const enqueue = (
      bytes: number,
      run: () => void,
      atomic = false,
      cpuBytes = bytes,
    ): void => {
      entry.remainingJobs += 1;
      const submission = options.submissions.enqueue({
        bytes,
        atomic,
        run: () => {
          if (entry.cancelled || disposed) return;
          run();
          resources.cpuReservedBytes = Math.max(
            0,
            resources.cpuReservedBytes - cpuBytes,
          );
          resources.memory?.setCpu(
            resources.cpuBuffers,
            resources.cpuReservedBytes,
          );
          entry.remainingJobs -= 1;
          if (entry.remainingJobs === 0) {
            entry.ready = true;
            if (entry.finishBarrier) entry.finishBarrier();
            else finish(entry);
          }
        },
        onError: (error) => {
          if (entry.groupError) {
            entry.groupError(error);
            return;
          }
          cancelPending(entry);
          failed.add(entry.id);
          safeCall(() => options.onError?.(error));
        },
      });
      entry.jobs.push(submission);
    };
    try {
      // Texture ownership is indivisible at vtkTexture's payload setter.
      // The tile already passed the residency budget; a large texture gets
      // its own admission frame instead of becoming a permanent load error.
      for (const decodedTexture of plan.textures) {
        const alphaSource =
          decodedTexture.kind === "rgba" && alphaSources.has(decodedTexture)
            ? decodedTexture
            : undefined;
        const alphaBytes = alphaSource
          ? alphaSource.width * alphaSource.height
          : 0;
        enqueue(
          textureByteLength(decodedTexture) + alphaBytes,
          () => {
            const texture = createTexture(decodedTexture);
            textures.set(decodedTexture, texture);
            resources.textures.add(texture);
            if (decodedTexture.kind === "rgba")
              resources.cpuBuffers.add(
                decodedTexture.rgba.buffer as ArrayBuffer,
              );
            else
              for (const level of decodedTexture.levels)
                resources.cpuBuffers.add(level.data.buffer as ArrayBuffer);
            if (alphaSource) {
              const alpha = new Uint8Array(alphaBytes);
              resources.cpuBuffers.add(alpha.buffer);
              for (let pixel = 0; pixel < alpha.length; pixel += 1)
                alpha[pixel] = alphaSource.rgba[pixel * 4 + 3]!;
              pickAlphaTextures.set(decodedTexture, {
                width: alphaSource.width,
                height: alphaSource.height,
                alpha,
                sampler: alphaSource.sampler,
              });
            }
          },
          true,
          alphaBytes,
        );
      }
      content.primitives.forEach((primitive) => {
        const totalTriangles = triangleCount(primitive);
        const perTriangle = bytesPerTriangle(primitive);
        const trianglesPerChunk = Math.max(
          1,
          Math.floor(maxJobBytes / perTriangle),
        );
        // A primitive that fits one slice is submitted as authored, indices
        // and all. Splitting is what forces triangle soup — a chunk cannot
        // carry the whole index buffer — and expanding a mesh that was never
        // going to be split copies every vertex once per triangle that
        // references it, for geometry identical to what the indices already
        // describe.
        if (!splits(primitive, maxJobBytes)) {
          enqueue(wholeGeometryBytes(primitive), () =>
            createPrimitive(resources, primitive, textures, pickAlphaTextures),
          );
          return;
        }
        for (
          let first = 0;
          first < totalTriangles;
          first += trianglesPerChunk
        ) {
          const count = Math.min(trianglesPerChunk, totalTriangles - first);
          enqueue(count * perTriangle, () =>
            createPrimitive(
              resources,
              primitiveChunk(primitive, first, count),
              textures,
              pickAlphaTextures,
            ),
          );
        }
      });
    } catch (error) {
      cancelPending(entry);
      failed.add(id);
      safeCall(() => options.onError?.(error));
      return "failed";
    }
    if (entry.remainingJobs === 0) finish(entry);
    workRevision += 1;
    return "queued";
  };

  const api: MeshAdapter = {
    resourcePlan(content) {
      const plan = realizationPlan(content, maxJobBytes);
      return {
        rendererBytes: plan.geometryBytes + plan.textureBytes,
        cpuBytes: plan.geometryBytes,
      };
    },
    resourceLeases: replacementLeases,
    estimateTileBytes(content) {
      const plan = realizationPlan(content, maxJobBytes);
      return plan.geometryBytes + plan.textureBytes;
    },
    requiredBytes: () => Math.max(requiredBytes, committedBytes()),
    clearRequiredBytes() {
      requiredBytes = 0;
    },
    trimReuse() {
      for (const [id, tile] of pooled) {
        unpool(id, tile);
        release(tile);
      }
    },
    restoreTile(id) {
      if (disposed || failed.has(id)) return "failed";
      const reusable = pooled.get(id);
      if (!reusable) return "absent";
      // Tile ids identify immutable content within this adapter. Source and
      // decode-configuration changes clear it, while placement is reapplied.
      try {
        for (const primitive of reusable.primitives)
          setActorState(reusable, primitive);
      } catch (error) {
        unpool(id, reusable);
        failed.add(id);
        release(reusable);
        safeCall(() => options.onError?.(error));
        return "failed";
      }
      unpool(id, reusable);
      admit(id, reusable);
      workRevision += 1;
      options.scheduleRender();
      return "restored";
    },

    submitTile(id, content, onSubmitted, replacementIds) {
      return submitTile(id, content, onSubmitted, replacementIds);
    },

    submitTileGroup(entries, replacementIds, reservations) {
      if (disposed || entries.length === 0) return "failed";
      const ids = new Set(entries.map((entry) => entry.id));
      if (
        ids.size !== entries.length ||
        entries.some(
          (entry) =>
            typeof entry.id !== "string" ||
            entry.id.length === 0 ||
            pending.has(entry.id) ||
            submitted.has(entry.id) ||
            failed.has(entry.id),
        )
      ) {
        return "failed";
      }
      const normalizedReplacements = [...new Set(replacementIds)].filter(
        (id) => submitted.has(id) && !replacementClaims.has(id),
      );
      const replacementBytes = normalizedReplacements.reduce((sum, id) => {
        const tile = submitted.get(id)!;
        return sum + tile.geometryBytes + tile.textureBytes;
      }, 0);
      const plans = entries.map((entry) =>
        realizationPlan(entry.content, maxJobBytes),
      );
      const groupBytes = plans.reduce(
        (sum, plan) => sum + plan.geometryBytes + plan.textureBytes,
        0,
      );
      trimPool(groupBytes);
      const peakBytes = reservedBytes() + groupBytes;
      const finalBytes = peakBytes - replacementBytes;
      if (finalBytes > resourceCeilingBytes) {
        requiredBytes = Math.max(requiredBytes, finalBytes);
        return {
          status: "blocked",
          refusal: new ResourcePolicyError(
            "renderer",
            finalBytes,
            resourceCeilingBytes,
            false,
            undefined,
            {
              reason: "configured-limit",
              finalBytes,
              peakBytes,
              wake: "policy",
            },
          ),
        };
      }

      let groupMemory: readonly MemoryLease[] = [];
      try {
        groupMemory =
          reservations ??
          options.memory?.reserveRendererGroup(
            plans.map((plan) => ({
              rendererBytes: plan.geometryBytes + plan.textureBytes,
              cpuBytes: plan.geometryBytes,
            })),
            replacementLeases(normalizedReplacements),
          ) ??
          [];
      } catch (error) {
        if (!(error instanceof ResourcePolicyError)) throw error;
        requiredBytes = Math.max(
          requiredBytes,
          reservedBytes() + groupBytes - replacementBytes,
        );
        return { status: "blocked", refusal: error };
      }

      const admitted: string[] = [];
      for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index]!;
        const outcome = submitTile(
          entry.id,
          entry.content,
          entry.onSubmitted,
          index === entries.length - 1 ? normalizedReplacements : [],
          plans[index],
          groupMemory[index],
        );
        if (outcome !== "queued") {
          for (const id of admitted) {
            if (!api.cancelTile(id)) api.retireTile(id);
          }
          for (const lease of groupMemory) lease.release();
          return outcome;
        }
        admitted.push(entry.id);
      }
      const groupEntries = admitted.map((id) => pending.get(id)!);
      let groupFailed = false;
      const cancelGroup = (error: unknown): void => {
        if (groupFailed) return;
        groupFailed = true;
        for (const entry of groupEntries) cancelPending(entry);
        for (const { id } of entries) failed.add(id);
        safeCall(() => options.onError?.(error));
      };
      const finishGroup = (): void => {
        if (groupFailed || groupEntries.some((entry) => !entry.ready)) return;
        // Attachment may fail. Keep the previous coverage until every
        // replacement is attached, then publish the whole group before
        // notifying observers that may recompute demand.
        for (const entry of groupEntries) attach(entry.resources);
        for (const id of options.retainReplacements
          ? []
          : normalizedReplacements) {
          const tile = withdraw(id);
          if (!tile) continue;
          drawn.delete(id);
          release(tile);
        }
        for (const entry of groupEntries) admitPending(entry);
        options.scheduleRender();
        for (const entry of groupEntries) notifySubmitted(entry);
      };
      for (const entry of groupEntries) {
        entry.finishBarrier = finishGroup;
        entry.groupError = cancelGroup;
        entry.group = groupEntries;
      }
      return "queued";
    },

    cancelTile(id) {
      const entry = pending.get(id);
      if (!entry) return false;
      cancelPending(entry);
      options.scheduleRender();
      return true;
    },

    retireTile(id) {
      const queued = pending.get(id);
      if (queued) {
        cancelPending(queued);
        options.scheduleRender();
        return true;
      }
      const tile = withdraw(id);
      if (!tile) return failed.delete(id);
      drawn.delete(id);
      // Keep invisible actors in the renderer while pooled. Removing them
      // destroys vtk render nodes and forces GPU uploads on cache reuse.
      // Pool eviction still releases the actors under the residency ceiling.
      for (const primitive of tile.primitives) setActorState(tile, primitive);
      if (options.retainReplacements) release(tile);
      else {
        pool(id, tile);
        trimPool();
      }
      workRevision += 1;
      options.scheduleRender();
      return true;
    },

    setDrawnTiles(ids) {
      if (disposed) return;
      const next = new Set(ids.filter((id) => submitted.has(id)));
      let changed = next.size !== drawn.size;
      if (!changed) for (const id of next) if (!drawn.has(id)) changed = true;
      if (!changed) return;
      const previous = drawn;
      drawn = next;
      for (const id of previous) {
        if (next.has(id)) continue;
        const tile = submitted.get(id);
        if (tile)
          for (const primitive of tile.primitives)
            primitive.actor.setVisibility(false);
      }
      for (const id of next) {
        if (previous.has(id)) continue;
        for (const primitive of submitted.get(id)!.primitives)
          primitive.actor.setVisibility(visible);
      }
      options.scheduleRender();
    },

    setBaseMatrix(matrix) {
      if (disposed) return;
      const next = matrix === null ? IDENTITY : Array.from(matrix);
      if (next.every((value, index) => value === baseMatrix[index])) return;
      baseMatrix = next;
      for (const tile of submitted.values()) {
        for (const primitive of tile.primitives) setActorState(tile, primitive);
      }
      for (const tile of pending.values()) {
        for (const primitive of tile.resources.primitives)
          setActorState(tile.resources, primitive);
      }
      options.scheduleRender();
    },

    setVisible(next) {
      if (disposed || visible === next) return;
      visible = next;
      for (const id of drawn) {
        const tile = submitted.get(id);
        if (tile)
          for (const primitive of tile.primitives)
            primitive.actor.setVisibility(visible);
      }
      options.scheduleRender();
    },

    setResourceCeilingBytes(bytes) {
      if (disposed || !Number.isFinite(bytes) || bytes < 0) return [];
      resourceCeilingBytes = Math.floor(bytes);
      // The speculative pool goes before any wanted upload does. Submitted
      // coverage is never punched out here: the member first admits a
      // shallower replacement and then retires descendants.
      trimPool();
      const cancelled: string[] = [];
      for (const entry of [...pending.values()].reverse()) {
        if (committedBytes() <= resourceCeilingBytes) break;
        cancelled.push(...cancelPending(entry));
      }
      return cancelled;
    },

    clearTiles() {
      if (!disposed) clearAll();
    },

    tileState(id) {
      return submitted.has(id)
        ? "submitted"
        : pending.has(id)
          ? "queued"
          : failed.has(id)
            ? "failed"
            : "absent";
    },

    submissionRevision: () => submissionRevision,

    submittedTileIds() {
      return [...submitted.keys()];
    },

    submittedTiles() {
      return drawnResources().map((tile) => ({
        id: tile.id,
        origin: tile.origin,
        primitives: tile.primitives.map((entry) => entry.primitive),
        ...(tile.bounds ? { bounds: tile.bounds } : {}),
      }));
    },

    workState() {
      return {
        workRevision,
        pendingJobs: pendingJobs(),
        residentBytes: sumOf(submittedBytes) + sumOf(pooledBytes),
      };
    },

    stats() {
      const submittedResources = [...submitted.values()];
      const resident = [...submittedResources, ...pooled.values()];
      const drawnTiles = drawnResources();
      const formats = new Set<string>();
      for (const tile of resident)
        for (const format of tile.formats) formats.add(format);
      const hasCompressed = [...formats].some((format) => format !== "rgba");
      const hasRgba = formats.has("rgba");
      return {
        workRevision,
        pendingTiles: pending.size,
        pendingJobs: pendingJobs(),
        submittedTiles: submittedResources.length,
        submittedTileIds: [...submitted.keys()],
        submittedPrimitives: submittedResources.reduce(
          (sum, tile) => sum + tile.primitiveCount,
          0,
        ),
        submittedActors: submittedResources.reduce(
          (sum, tile) => sum + tile.primitives.length,
          0,
        ),
        pooledTiles: pooled.size,
        logicalGeometryUploadBytes,
        gpuGeometryUploadBytes,
        logicalTextureUploadBytes,
        logicalUploadBytes:
          logicalGeometryUploadBytes + logicalTextureUploadBytes,
        residentGeometryBytes: submittedBytes.geometry + pooledBytes.geometry,
        submittedTextureBytes: submittedBytes.texture,
        pooledTextureBytes: pooledBytes.texture,
        residentTextureBytes: submittedBytes.texture + pooledBytes.texture,
        residentBytes: sumOf(submittedBytes) + sumOf(pooledBytes),
        resourceCeilingBytes,
        drawnTiles: drawnTiles.length,
        drawnTileIds: [...drawn],
        drawnPrimitives: drawnTiles.reduce(
          (sum, tile) => sum + tile.primitiveCount,
          0,
        ),
        drawnActors: drawnTiles.reduce(
          (sum, tile) => sum + tile.primitives.length,
          0,
        ),
        drawnTextureBytes: drawnTiles.reduce(
          (sum, tile) => sum + tile.textureBytes,
          0,
        ),
        drawnTriangles: drawnTiles.reduce(
          (sum, tile) =>
            sum +
            tile.primitives.reduce(
              (inner, entry) => inner + triangleCount(entry.primitive),
              0,
            ),
          0,
        ),
        visible,
        textureRepresentation:
          hasCompressed && hasRgba
            ? "mixed"
            : hasCompressed
              ? "compressed"
              : hasRgba
                ? "rgba"
                : "none",
        textureFormats: [...formats].sort(),
      } satisfies MeshAdapterStats;
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      clearAll();
    },
  };
  return api;
};
