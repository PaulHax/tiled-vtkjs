import type { Vec3 } from "../../core/geometry";
import { multiply } from "../../core/mat4";
import { length, subtract } from "../../core/vec3";
import type {
  FrameContext,
  OverlayContext,
  RenderLayer,
} from "../../core/renderLayer";
import {
  projectionMatrix,
  viewRotationMatrix,
  type SceneCamera,
} from "../../core/sceneCamera";
import type { ResourcePipeline } from "../../core/stream/resourcePipeline";
import type { TileId } from "../../core/webMercator";
import { ONE_EM } from "../symbols/shaping";
import {
  DEFAULT_FADE_DURATION,
  QUAD_STRIDE,
  type Fade,
  type PlacementResult,
} from "../symbols/placement";
import type { Glyph } from "../symbols/glyphPbf";
import type { GlyphAtlas } from "./glyphAtlas";
import type { SpriteAtlas } from "./spriteAtlas";
import {
  FRAME_BYTES,
  INSTANCE_BYTES,
  PART_FLOATS,
  symbolShader,
} from "./symbolShader";
import { premultipliedOver } from "./tilePipelines";

/** Project onto the current ground surface. */
export type SymbolScenePoint = (
  mapTile: TileId,
  localX: number,
  localY: number,
) => Vec3 | undefined;

export type SymbolLayerOptions = Readonly<{
  device: () => GPUDevice | undefined;
  resources: ResourcePipeline;
  glyphs: GlyphAtlas;
  sprite: SpriteAtlas;
  /** Defer glyph insertion until first use. */
  glyph?: (fontFamily: string, charCode: number) => Glyph | undefined;
  onError?: (cause: unknown) => void;
}>;

export type SymbolLayer = RenderLayer & {
  /** Retain the visible layout until new buffers reach the GPU. */
  setPlacement(placement: PlacementResult, worldPoint: SymbolScenePoint): void;
  /** Flush atlas changes. */
  atlasChanged(): void;
  fading(time: number): boolean;
  setVisible(visible: boolean): void;
};

type Built = Readonly<{
  device: GPUDevice;
  instances?: GPUBuffer;
  parts?: GPUBuffer;
  iconCount: number;
  sdfIconCount: number;
  textCount: number;
  origin: Vec3;
  time: number;
}>;

type RenderPipelines = Readonly<{
  device: GPUDevice;
  format: GPUTextureFormat;
  layout: GPUBindGroupLayout;
  icon: GPURenderPipeline;
  halo: GPURenderPipeline;
  fill: GPURenderPipeline;
  sdfIconHalo: GPURenderPipeline;
  sdfIconFill: GPURenderPipeline;
  sampler: GPUSampler;
  frame: GPUBuffer;
}>;

type DrawGroups = Readonly<{
  key: readonly unknown[];
  icon: GPUBindGroup;
  text: GPUBindGroup;
}>;

const buildPipelines = (
  gpuDevice: GPUDevice,
  format: GPUTextureFormat,
): RenderPipelines => {
  const loadedModule = gpuDevice.createShaderModule({
    label: "vector symbols",
    code: symbolShader,
  });
  const shaderStages = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
  const layoutSpec = gpuDevice.createBindGroupLayout({
    label: "vector symbols",
    entries: [
      { binding: 0, visibility: shaderStages, buffer: { type: "uniform" } },
      {
        binding: 1,
        visibility: shaderStages,
        buffer: { type: "read-only-storage" },
      },
      {
        binding: 2,
        visibility: GPUShaderStage.VERTEX,
        texture: { sampleType: "depth" },
      },
      {
        binding: 3,
        visibility: shaderStages,
        texture: { sampleType: "float" },
      },
      {
        binding: 4,
        visibility: GPUShaderStage.FRAGMENT,
        sampler: { type: "filtering" },
      },
    ],
  });
  const pipelineLayout = gpuDevice.createPipelineLayout({
    bindGroupLayouts: [layoutSpec],
  });
  const renderPipeline = (entryPoint: string, sdfIcon = false) =>
    gpuDevice.createRenderPipeline({
      label: "vector symbols " + entryPoint + (sdfIcon ? " sdf icon" : ""),
      layout: pipelineLayout,
      vertex: {
        module: loadedModule,
        entryPoint: "vertexMain",
        buffers: [
          {
            arrayStride: INSTANCE_BYTES,
            stepMode: "instance",
            attributes: [
              { shaderLocation: 0, offset: 0, format: "float32x3" },
              { shaderLocation: 1, offset: 12, format: "float32x3" },
              { shaderLocation: 2, offset: 24, format: "float32x4" },
              { shaderLocation: 3, offset: 40, format: "uint16x4" },
              { shaderLocation: 4, offset: 48, format: "uint32" },
            ],
          },
        ],
      },
      fragment: {
        module: loadedModule,
        entryPoint,
        targets: [{ format, blend: premultipliedOver }],
        ...(sdfIcon ? { constants: { sdfIcon: 1 } } : {}),
      },
      primitive: { topology: "triangle-list" },
    });
  return {
    device: gpuDevice,
    format,
    layout: layoutSpec,
    icon: renderPipeline("iconMain"),
    halo: renderPipeline("haloMain"),
    fill: renderPipeline("fillMain"),
    sdfIconHalo: renderPipeline("haloMain", true),
    sdfIconFill: renderPipeline("fillMain", true),
    sampler: gpuDevice.createSampler({
      minFilter: "linear",
      magFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    }),
    frame: gpuDevice.createBuffer({
      label: "vector symbols frame",
      size: FRAME_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    }),
  };
};

const fadeEndOf = (transition: Fade) =>
  transition.from === transition.to
    ? -Infinity
    : transition.start + DEFAULT_FADE_DURATION;

/** Instance one quad per glyph or icon above the scene. */
export const createSymbolLayer = (
  settings: SymbolLayerOptions,
): SymbolLayer => {
  const {
    resources: assets,
    glyphs: fontGlyphs,
    sprite: spriteImage,
  } = settings;
  let placement: PlacementResult | undefined;
  let worldPoint: SymbolScenePoint | undefined;
  let needsPlacement = false;
  let needsAtlasUpload = true;
  let buffers: Built | undefined;
  let pipelines: RenderPipelines | undefined;
  let groups: DrawGroups | undefined;
  let fontTexture: GPUTexture | undefined;
  let iconTexture: GPUTexture | undefined;
  let abortUpload: (() => void) | undefined;
  let viewCamera: SceneCamera | undefined;
  let timeMs = 0;
  let visible = true;
  let fadeDeadline = -Infinity;

  const releaseBuilt = () => {
    buffers?.instances?.destroy();
    buffers?.parts?.destroy();
    buffers = undefined;
    groups = undefined;
  };

  const freeResources = () => {
    abortUpload?.();
    abortUpload = undefined;
    releaseBuilt();
    pipelines?.frame.destroy();
    pipelines = undefined;
    fontGlyphs.release();
    spriteImage.release();
    fontTexture = undefined;
    iconTexture = undefined;
    needsAtlasUpload = true;
    needsPlacement = placement !== undefined;
  };

  /** Retry overflow with visible glyphs alone. Report any remaining misses. */
  const addGlyphs = (output: PlacementResult) => {
    const inputSource = settings.glyph;
    if (!inputSource) return;
    const desired = new Map<string, Map<number, Glyph>>();
    let unavailable = false;
    for (const { text: content } of output.symbols) {
      if (!content) continue;
      let stack = desired.get(content.fontStack);
      if (!stack) desired.set(content.fontStack, (stack = new Map()));
      for (let i = 0; i < content.quadCount; i++) {
        const charCode =
          output.quads[(content.firstQuad + i) * QUAD_STRIDE + 8]!;
        if (stack.has(charCode)) continue;
        const fontGlyph = inputSource(content.fontStack, charCode);
        if (!fontGlyph) continue;
        stack.set(charCode, fontGlyph);
        if (!fontGlyphs.get(content.fontStack, charCode)) unavailable = true;
      }
    }
    if (!unavailable) return;
    const includeAll = () =>
      [...desired].reduce(
        (rejected, [fontFamily, stack]) =>
          rejected + fontGlyphs.add(fontFamily, stack.values()).length,
        0,
      );
    if (!includeAll()) return;
    fontGlyphs.clear();
    const rejectedGlyphs = includeAll();
    if (rejectedGlyphs)
      settings.onError?.(
        new RangeError(
          rejectedGlyphs + " visible glyphs exceed atlas capacity",
        ),
      );
  };

  const build = (gpuDevice: GPUDevice, cameraPosition: Vec3): Built => {
    const output = placement!;
    const scenePointAt = worldPoint!;
    addGlyphs(output);
    const relative = (p: Vec3) => subtract(p, cameraPosition);
    const symbols = [...output.symbols].sort((a, b) => a.layer - b.layer);
    const pieces: number[] = [];
    const iconQuads: number[][] = [];
    const sdfQuads: number[][] = [];
    const textQuads: number[][] = [];
    const quads = output.quads;
    const appendPart = (
      anchorPoint: Vec3,
      transition: Fade,
      shade: readonly number[],
      outline: readonly number[],
      mapStyle: readonly number[],
    ) => {
      const itemIndex = pieces.length / PART_FLOATS;
      pieces.push(
        ...relative(anchorPoint),
        0,
        ...shade,
        ...outline,
        ...mapStyle,
        0,
        transition.from,
        transition.to,
        transition.start - output.time,
        0,
      );
      return itemIndex;
    };
    const quadAt = (symbol: (typeof symbols)[number], index: number) => {
      const baseValue = index * QUAD_STRIDE;
      const localX = quads[baseValue]!;
      const localY = quads[baseValue + 1]!;
      const position = scenePointAt(symbol.tile, localX, localY);
      if (!position) return undefined;
      const deltaX = quads[baseValue + 2]!;
      const deltaY = quads[baseValue + 3]!;
      let heading = [0, 0, 0];
      if (deltaX !== 0 || deltaY !== 0) {
        const tip = scenePointAt(
          symbol.tile,
          localX + deltaX * 64,
          localY + deltaY * 64,
        );
        if (tip) {
          const tangent = subtract(tip, position);
          const magnitude = length(tangent);
          if (magnitude > 0)
            heading = tangent.map((value) => value / magnitude);
        }
      }
      return {
        head: [
          ...relative(position),
          ...heading,
          quads[baseValue + 4]!,
          quads[baseValue + 5]!,
          quads[baseValue + 6]!,
          quads[baseValue + 7]!,
        ],
        codePoint: quads[baseValue + 8]!,
      };
    };
    for (const symbol of symbols) {
      const anchor = scenePointAt(symbol.tile, symbol.x, symbol.y);
      if (!anchor) continue;
      if (symbol.icon) {
        const iconImage = symbol.icon;
        const item = spriteImage.get(iconImage.name);
        if (item) {
          const piece = appendPart(
            anchor,
            iconImage.fade,
            iconImage.color,
            iconImage.haloColor,
            [iconImage.haloWidth, iconImage.haloBlur, iconImage.size],
          );
          const list = iconImage.sdf ? sdfQuads : iconQuads;
          for (let i = 0; i < iconImage.quadCount; i++) {
            const quad = quadAt(symbol, iconImage.firstQuad + i);
            if (quad)
              list.push([
                ...quad.head,
                item.x,
                item.y,
                item.width,
                item.height,
                piece,
              ]);
          }
        }
      }
      const content = symbol.text;
      if (content) {
        const piece = appendPart(
          anchor,
          content.fade,
          content.color,
          content.haloColor,
          [content.haloWidth, content.haloBlur, content.size / ONE_EM],
        );
        for (let i = 0; i < content.quadCount; i++) {
          const quad = quadAt(symbol, content.firstQuad + i);
          if (!quad) continue;
          const item = fontGlyphs.get(content.fontStack, quad.codePoint);
          if (!item || !item.width || !item.height) continue;
          textQuads.push([
            ...quad.head,
            item.x,
            item.y,
            item.width,
            item.height,
            piece,
          ]);
        }
      }
    }
    const count = iconQuads.length + sdfQuads.length + textQuads.length;
    if (!count)
      return {
        device: gpuDevice,
        iconCount: 0,
        sdfIconCount: 0,
        textCount: 0,
        origin: cameraPosition,
        time: output.time,
      };
    const instanceBytes = new ArrayBuffer(count * INSTANCE_BYTES);
    const floatView = new Float32Array(instanceBytes);
    const shortView = new Uint16Array(instanceBytes);
    const wordList = new Uint32Array(instanceBytes);
    [...iconQuads, ...sdfQuads, ...textQuads].forEach((row, index) => {
      const packedWord = (index * INSTANCE_BYTES) / 4;
      for (let i = 0; i < 10; i++) floatView[packedWord + i] = row[i]!;
      for (let i = 0; i < 4; i++)
        shortView[(packedWord + 10) * 2 + i] = row[10 + i]!;
      wordList[packedWord + 12] = row[14]!;
    });
    const instances = gpuDevice.createBuffer({
      label: "vector symbol quads",
      size: instanceBytes.byteLength,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    gpuDevice.queue.writeBuffer(instances, 0, instanceBytes);
    const partData = Float32Array.from(pieces);
    const partBuffer = gpuDevice.createBuffer({
      label: "vector symbol parts",
      size: partData.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    gpuDevice.queue.writeBuffer(partBuffer, 0, partData);
    return {
      device: gpuDevice,
      instances,
      parts: partBuffer,
      iconCount: iconQuads.length,
      sdfIconCount: sdfQuads.length,
      textCount: textQuads.length,
      origin: cameraPosition,
      time: output.time,
    };
  };

  const uploadData = (gpuDevice: GPUDevice) => {
    abortUpload = undefined;
    // Assets that arrive after layout invalidate quad buffers.
    const rebuild =
      needsPlacement || needsAtlasUpload || buffers?.device !== gpuDevice;
    needsAtlasUpload = false;
    if (rebuild && placement && worldPoint && viewCamera) {
      needsPlacement = false;
      const nextValue = build(gpuDevice, viewCamera.eye);
      releaseBuilt();
      buffers = nextValue;
    }
    fontTexture = fontGlyphs.upload(gpuDevice);
    iconTexture = spriteImage.upload(gpuDevice);
    assets.invalidate();
  };

  const resourceGroups = (
    graphics: RenderPipelines,
    active: Built,
    depth: GPUTextureView,
  ): DrawGroups => {
    const lookupKey = [depth, fontTexture, iconTexture, active.parts];
    if (
      groups &&
      groups.key.every((value, itemIndex) => value === lookupKey[itemIndex])
    )
      return groups;
    const batch = (imageTexture: GPUTexture) =>
      graphics.device.createBindGroup({
        layout: graphics.layout,
        entries: [
          { binding: 0, resource: { buffer: graphics.frame } },
          { binding: 1, resource: { buffer: active.parts! } },
          { binding: 2, resource: depth },
          { binding: 3, resource: imageTexture.createView() },
          { binding: 4, resource: graphics.sampler },
        ],
      });
    groups = {
      key: lookupKey,
      icon: batch(iconTexture!),
      text: batch(fontTexture!),
    };
    return groups;
  };

  const frameUniforms = new Float32Array(FRAME_BYTES / 4);
  const updateFrame = (
    graphics: RenderPipelines,
    active: Built,
    currentView: SceneCamera,
    overlayLayer: OverlayContext,
  ) => {
    const [canvasWidth, canvasHeight] = overlayLayer.canvasSize;
    const cssToCanvas = canvasWidth / currentView.viewportCssPx[0];
    frameUniforms.set(
      multiply(projectionMatrix(currentView), viewRotationMatrix(currentView)),
      0,
    );
    for (let i = 0; i < 3; i++) {
      const delta = active.origin[i]! - currentView.eye[i]!;
      const upper = Math.fround(delta);
      frameUniforms[16 + i] = upper;
      frameUniforms[20 + i] = delta - upper;
    }
    const [left, top, width, height] = currentView.projection.viewport;
    frameUniforms.set(
      [left, top, width, height].map((inputValue) => inputValue * cssToCanvas),
      24,
    );
    frameUniforms.set(
      [canvasWidth, canvasHeight, cssToCanvas, timeMs - active.time],
      28,
    );
    frameUniforms.set(
      [
        currentView.near,
        currentView.far ?? 0,
        overlayLayer.depthScale[0],
        overlayLayer.depthScale[1],
      ],
      32,
    );
    frameUniforms[36] = DEFAULT_FADE_DURATION;
    graphics.device.queue.writeBuffer(graphics.frame, 0, frameUniforms);
  };

  return {
    pass: "overlay",
    setPlacement(next, scenePointAt) {
      placement = next;
      worldPoint = scenePointAt;
      needsPlacement = true;
      fadeDeadline = -Infinity;
      for (const { text: content, icon: iconImage } of next.symbols)
        for (const fade of [content?.fade, iconImage?.fade])
          if (fade) fadeDeadline = Math.max(fadeDeadline, fadeEndOf(fade));
      assets.invalidate();
    },
    atlasChanged() {
      needsAtlasUpload = true;
      assets.invalidate();
    },
    fading: (time) => visible && time < fadeDeadline,
    setVisible(nextValue) {
      visible = nextValue;
      assets.invalidate();
    },
    prepare(ctx: FrameContext) {
      viewCamera = ctx.camera;
      const device = settings.device();
      if (!device) return;
      if (buffers && buffers.device !== device) freeResources();
      const wanted = needsPlacement || needsAtlasUpload || !buffers;
      if (wanted && placement && !abortUpload)
        abortUpload = assets.uploads.enqueue({
          priority: () => 2,
          run: () => uploadData(device),
          onError: (cause) => settings.onError?.(cause),
        });
    },
    commit(ctx) {
      viewCamera = ctx.camera;
      timeMs = ctx.timestamp;
      if (visible && timeMs < fadeDeadline) assets.invalidate();
    },
    encodeOverlay(overlayLayer) {
      const current = buffers;
      if (
        !visible ||
        !viewCamera ||
        !current?.instances ||
        current.device !== overlayLayer.device ||
        !fontTexture ||
        !iconTexture
      )
        return;
      if (
        pipelines?.device !== overlayLayer.device ||
        pipelines.format !== overlayLayer.format
      ) {
        pipelines?.frame.destroy();
        groups = undefined;
        pipelines = buildPipelines(overlayLayer.device, overlayLayer.format);
      }
      const graphics = pipelines;
      updateFrame(graphics, current, viewCamera, overlayLayer);
      const { icon: iconImage, text: content } = resourceGroups(
        graphics,
        current,
        overlayLayer.depth,
      );
      const { pass } = overlayLayer;
      pass.setVertexBuffer(0, current.instances);
      const { iconCount, sdfIconCount, textCount } = current;
      if (iconCount || sdfIconCount) pass.setBindGroup(0, iconImage);
      if (iconCount) {
        pass.setPipeline(graphics.icon);
        pass.draw(6, iconCount, 0, 0);
      }
      if (sdfIconCount) {
        pass.setPipeline(graphics.sdfIconHalo);
        pass.draw(6, sdfIconCount, 0, iconCount);
        pass.setPipeline(graphics.sdfIconFill);
        pass.draw(6, sdfIconCount, 0, iconCount);
      }
      if (textCount) {
        const firstItem = iconCount + sdfIconCount;
        pass.setBindGroup(0, content);
        pass.setPipeline(graphics.halo);
        pass.draw(6, textCount, 0, firstItem);
        pass.setPipeline(graphics.fill);
        pass.draw(6, textCount, 0, firstItem);
      }
    },
    residentBytes: () =>
      fontGlyphs.residentBytes() +
      spriteImage.residentBytes() +
      (buffers?.instances?.size ?? 0) +
      (buffers?.parts?.size ?? 0) +
      (pipelines ? FRAME_BYTES : 0),
    releaseGraphicsResources: freeResources,
    dispose() {
      freeResources();
      placement = undefined;
      worldPoint = undefined;
    },
  };
};
