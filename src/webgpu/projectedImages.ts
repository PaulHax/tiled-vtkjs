import { newStorageArray } from "@kitware/vtk.js/Rendering/WebGPU/Helpers/StorageArray";
import vtkWebGPUShaderCache from "@kitware/vtk.js/Rendering/WebGPU/ShaderCache";
import type { Vec3 } from "../core/geometry";
import type { RenderLayer } from "../core/renderLayer";

/** Maximum simultaneously visible projected images in a scene. */
export const MAX_PROJECTED_IMAGES = 4;
type Source = GPUCopyExternalImageSource;
type RetainedSource = { readonly image: Source; readonly release?: () => void };

/** Video frames and image bitmaps may be closed after add or update returns. */
export type ProjectedImageOptions = {
  readonly source: Source;
  /** Column-major scene-world to image clip coordinates. */
  readonly worldToClip: ArrayLike<number>;
  readonly opacity?: number;
  /** Higher values paint over lower values. */
  readonly order?: number;
};

export type ProjectedImage = {
  /** A source update uploads new pixels. Pose and appearance updates reuse existing pixels. */
  update(options: Partial<ProjectedImageOptions>): void;
  setVisible(visible: boolean): void;
  release(): void;
};

type View = {
  readonly texture: GPUTexture;
  readonly worldToClip: Float64Array;
  readonly opacity: number;
};

type Entry = {
  options: ReturnType<typeof optionsFor>;
  source?: RetainedSource;
  visible: boolean;
  dirty: boolean;
  texture?: GPUTexture;
};

const dimensions = (source: Source): readonly [number, number] => {
  if ("videoWidth" in source) return [source.videoWidth, source.videoHeight];
  if ("displayWidth" in source)
    return [source.displayWidth, source.displayHeight];
  if ("naturalWidth" in source)
    return [source.naturalWidth, source.naturalHeight];
  return [source.width, source.height];
};

const sourceSize = (source: Source) => {
  const [width, height] = dimensions(source);
  if (width <= 0 || height <= 0)
    throw new RangeError("A projected image source must have a nonzero size");
  return { width, height };
};

const retainSource = (source: Source): RetainedSource => {
  const { width, height } = sourceSize(source);
  if ("clone" in source) {
    const frame = source.clone();
    return { image: frame, release: () => frame.close() };
  }
  if ("close" in source) {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Cannot retain the projected image bitmap");
    context.drawImage(source, 0, 0);
    return { image: canvas };
  }
  return { image: source };
};

const optionsFor = ({
  worldToClip,
  opacity = 1,
  order = 0,
}: Omit<ProjectedImageOptions, "source">) => {
  const matrix = Float64Array.from(worldToClip);
  if (matrix.length !== 16 || !matrix.every(Number.isFinite))
    throw new RangeError(
      "A projected image requires a finite world-to-clip matrix",
    );
  if (!Number.isFinite(opacity) || opacity < 0 || opacity > 1)
    throw new RangeError(
      "Projected image opacity must be between zero and one",
    );
  if (!Number.isFinite(order))
    throw new RangeError("Projected image order must be finite");
  return { worldToClip: matrix, opacity, order };
};

export function createProjectedImages(
  device: () => GPUDevice | null,
  invalidate: () => void,
  onError?: (error: unknown) => void,
) {
  const capture = (source: Source) => {
    try {
      return retainSource(source);
    } catch (error) {
      onError?.(error);
      return undefined;
    }
  };
  const entries = new Set<Entry>();
  const reserveVisible = () => {
    const count = [...entries].filter(({ visible }) => visible).length;
    if (count >= MAX_PROJECTED_IMAGES)
      throw new RangeError(
        "The scene supports at most " +
          MAX_PROJECTED_IMAGES +
          " visible projected images",
      );
  };
  let gpu: GPUDevice | undefined;
  let views: readonly View[] = [];
  let disposed = false;
  const forget = (entry: Entry) => {
    entry.texture?.destroy();
    entry.texture = undefined;
    entry.dirty = true;
  };
  const reset = () => {
    views = [];
    for (const entry of entries) forget(entry);
    gpu = undefined;
  };
  const layer: RenderLayer = {
    pass: "opaque",
    prepare() {
      const next = device() ?? undefined;
      if (next !== gpu) {
        reset();
        gpu = next;
      }
      if (!gpu) return;
      views = [...entries]
        .sort((a, b) => a.options.order - b.options.order)
        .flatMap((entry) => {
          if (!entry.visible || !entry.options.opacity) return [];
          const { source } = entry;
          const { worldToClip, opacity } = entry.options;
          if (entry.dirty && source) {
            entry.dirty = false;
            const prior = entry.texture;
            let texture = prior;
            try {
              const size = sourceSize(source.image);
              if (prior?.width !== size.width || prior.height !== size.height) {
                texture = gpu!.createTexture({
                  label: "projected image",
                  size,
                  format: "rgba8unorm",
                  usage:
                    GPUTextureUsage.COPY_DST |
                    GPUTextureUsage.RENDER_ATTACHMENT |
                    GPUTextureUsage.TEXTURE_BINDING,
                });
              }
              gpu!.queue.copyExternalImageToTexture(
                { source: source.image },
                { texture: texture! },
                size,
              );
              if (prior !== texture) prior?.destroy();
              entry.texture = texture;
            } catch (error: unknown) {
              if (prior !== texture) texture?.destroy();
              onError?.(error);
            }
          }
          return entry.texture
            ? [{ texture: entry.texture, worldToClip, opacity }]
            : [];
        });
    },
    commit() {},
    residentBytes: () =>
      [...entries].reduce(
        (bytes, entry) =>
          bytes +
          (entry.texture ? entry.texture.width * entry.texture.height * 4 : 0),
        0,
      ),
    releaseGraphicsResources: reset,
    dispose() {
      disposed = true;
      reset();
      for (const entry of entries) entry.source?.release?.();
      entries.clear();
    },
  };
  return {
    layer,
    views: () => views,
    add(options: ProjectedImageOptions): ProjectedImage {
      if (disposed) throw new Error("The streaming scene is disposed");
      reserveVisible();
      const entry: Entry = {
        options: optionsFor(options),
        source: capture(options.source),
        visible: true,
        dirty: true,
      };
      entries.add(entry);
      invalidate();
      return {
        update(next) {
          if (!entries.has(entry)) return;
          const normalized = optionsFor({
            worldToClip: next.worldToClip ?? entry.options.worldToClip,
            opacity: next.opacity ?? entry.options.opacity,
            order: next.order ?? entry.options.order,
          });
          if (next.source !== undefined) {
            const source = capture(next.source);
            if (!source) return;
            entry.source?.release?.();
            entry.source = source;
            entry.dirty = true;
          }
          entry.options = normalized;
          invalidate();
        },
        setVisible(visible) {
          if (!entries.has(entry) || entry.visible === visible) return;
          if (visible) reserveVisible();
          entry.visible = visible;
          invalidate();
        },
        release() {
          if (!entries.delete(entry)) return;
          entry.source?.release?.();
          forget(entry);
          invalidate();
        },
      };
    },
  };
}

export type ProjectedViews = () => readonly View[];

export type ProjectionDraws = {
  readonly buffer: GPUBuffer;
  readonly textures: readonly GPUTexture[];
};

const rowSize = 20;
const indexStride = rowSize * MAX_PROJECTED_IMAGES;
const formatSize = Float32Array.BYTES_PER_ELEMENT;

export function createProjectionDraws() {
  let table: GPUBuffer | undefined;
  let capacity = 0;
  let rows = new Float32Array(0);
  const release = () => {
    table?.destroy();
    table = undefined;
    capacity = 0;
    rows = new Float32Array(0);
  };
  return {
    submit(
      device: GPUDevice,
      views: readonly View[],
      origins: readonly { index: number; origin: Vec3 }[],
    ): ProjectionDraws | undefined {
      if (!views.length || !origins.length) return;
      const count = origins.reduce((n, item) => Math.max(n, item.index + 1), 0);
      if (count > capacity) {
        release();
        capacity = 2 ** Math.ceil(Math.log2(count));
        rows = new Float32Array(capacity * indexStride);
        table = device.createBuffer({
          label: "projected image transforms",
          size: rows.byteLength,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.STORAGE,
        });
      }
      for (const {
        index,
        origin: [x, y, z],
      } of origins) {
        views.forEach(({ worldToClip: m, opacity }, image) => {
          const offset = index * indexStride + image * rowSize;
          rows.set(m, offset);
          for (let row = 0; row < 4; row++) {
            rows[offset + 12 + row] =
              m[row]! * x + m[row + 4]! * y + m[row + 8]! * z + m[row + 12]!;
          }
          rows[offset + 16] = opacity;
        });
      }
      device.queue.writeBuffer(table!, 0, rows, 0, count * indexStride);
      return { buffer: table!, textures: views.map(({ texture }) => texture) };
    },
    bytes: () => capacity * indexStride * formatSize,
    release,
  };
}

type Shader = {
  addOutput(type: string, name: string, interpolation?: string): void;
  getCode(): string;
  setCode(code: string): void;
};

export function addProjectionShaders(
  shaders: { vertex: Shader; fragment: Shader },
  count: number,
  index: string,
  position: string,
) {
  if (!count) return;
  const { vertex, fragment } = shaders;
  const substitute = (stage: Shader, marker: string, code: string) =>
    stage.setCode(
      vtkWebGPUShaderCache.substitute(stage.getCode(), marker, code).result,
    );
  for (const stage of [vertex, fragment])
    substitute(
      stage,
      "//VTK::ProjectedImage::Dec",
      "struct ProjectedImageRow { clip: mat4x4f, opacity: vec4f };",
    );

  const transforms: string[] = [];
  const blends: string[] = [];
  for (let image = 0; image < count; image++) {
    const clip = "imageClip" + image;
    const alpha = "imageOpacity" + image;
    const row = "imageRow" + image;
    vertex.addOutput("vec4f", clip);
    vertex.addOutput("f32", alpha, "flat");
    transforms.push(
      "let " +
        row +
        " = projectedImageRows[" +
        index +
        " * " +
        MAX_PROJECTED_IMAGES +
        "u + " +
        image +
        "u];",
      "output." + clip + " = " + row + ".clip * vec4f(" + position + ", 1.0);",
      "output." + alpha + " = " + row + ".opacity.x;",
    );
    blends.push(
      "{ let clip = input." + clip + ";",
      "if (clip.w > 0.0 && all(abs(clip.xy) <= vec2f(clip.w))) {",
      "let uv = (clip.xy / clip.w) * vec2f(0.5, -0.5) + vec2f(0.5);",
      "let paint = textureSampleLevel(projectedImage" +
        image +
        ", projectedImageSampler, uv, 0.0);",
      "computedColor = vec4f(mix(computedColor.rgb, paint.rgb, paint.a * input." +
        alpha +
        "), computedColor.a);",
      "} }",
    );
  }
  substitute(vertex, "//VTK::ProjectedImage::Position", transforms.join("\n"));
  substitute(fragment, "//VTK::ProjectedImage::Blend", blends.join("\n"));
}

export function createProjectionBindings() {
  const storage = newStorageArray("projectedImageRows", "ProjectedImageRow");
  const time = { getMTime: () => 0 };
  const fragment = GPUShaderStage.FRAGMENT;
  let sampler: object | undefined;
  const bySlot = Array.from(
    { length: MAX_PROJECTED_IMAGES },
    () => new WeakMap<GPUTexture, object>(),
  );
  let current: GPUBuffer | undefined;

  return {
    bind(device: GPUDevice, state: ProjectionDraws) {
      if (current !== state.buffer) {
        const buffer = state.buffer;
        storage.setBuffer({ getHandle: () => buffer } as never);
        current = buffer;
      }
      if (!sampler) {
        const resource = device.createSampler({
          minFilter: "linear",
          magFilter: "linear",
        });
        sampler = {
          getBindGroupLayoutEntry: () => ({
            visibility: fragment,
            sampler: { type: "filtering" },
          }),
          getBindGroupEntry: () => ({ resource }),
          getBindGroupTime: () => time,
          getShaderCode: (binding: number, group: number) =>
            "@binding(" +
            binding +
            ") @group(" +
            group +
            ") var projectedImageSampler: sampler;",
        };
      }
      return [
        storage,
        sampler,
        ...state.textures.map((texture, slot) => {
          const cached = bySlot[slot]!.get(texture);
          if (cached) return cached;
          const resource = texture.createView();
          const binding = {
            getBindGroupLayoutEntry: () => ({
              visibility: fragment,
              texture: { sampleType: "float" },
            }),
            getBindGroupEntry: () => ({ resource }),
            getBindGroupTime: () => time,
            getShaderCode: (binding: number, group: number) =>
              "@binding(" +
              binding +
              ") @group(" +
              group +
              ") var projectedImage" +
              slot +
              ": texture_2d<f32>;",
          };
          bySlot[slot]!.set(texture, binding);
          return binding;
        }),
      ];
    },
    reset() {
      sampler = undefined;
      current = undefined;
    },
  };
}
