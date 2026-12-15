import type { SceneFrame } from "../../src/core/sceneFrame";
import type { TileId } from "../../src/core/webMercator";
import {
  globe,
  sceneFrameAt,
  terrainRgb,
  xyzImagery,
  type SceneContentContext,
} from "../../src/scene/index";
import { createGlyphRanges } from "../../src/vector/symbols/glyphRanges";
import { GLYPH_BORDER, type Glyph } from "../../src/vector/symbols/glyphPbf";
import { createLabelProjection } from "../../src/vector/symbols/labelProjection";
import {
  QUAD_STRIDE,
  type Fade,
  type PlacedSymbol,
  type PlacementResult,
} from "../../src/vector/symbols/placement";
import { loadSprite } from "../../src/vector/symbols/sprite";
import { createGlyphAtlas } from "../../src/vector/webgpu/glyphAtlas";
import { createSpriteAtlas } from "../../src/vector/webgpu/spriteAtlas";
import { createSymbolLayer } from "../../src/vector/webgpu/symbolLayer";
import { createFrameLoop, createSceneHost } from "../../src/webgpu";
import {
  LABELS,
  ORIGIN,
  TILE,
  atlasLabel,
  cameraAt,
  lonLatAt,
  type FixtureLabel,
} from "./symbolLayerFixture";

const FONT_STACK = "Synthetic Sans Regular";
const statusElement = document.body;
const showError = (cause: unknown) => {
  statusElement.dataset.error = String(
    cause instanceof Error ? (cause.stack ?? cause.message) : cause,
  );
};

const frameState: SceneFrame = sceneFrameAt({ ...ORIGIN, height: 0 });
const viewCamera = cameraAt(1200);

const tilePoint = (eastward: number, northward: number) => {
  const { lon: longitude, lat: latitude } = lonLatAt(eastward, northward);
  const tilesPerAxis = 2 ** TILE.z;
  const tileX = ((longitude + 180) / 360) * tilesPerAxis - TILE.x;
  const projectedMap =
    (1 - Math.asinh(Math.tan((latitude * Math.PI) / 180)) / Math.PI) / 2;
  const tileY = projectedMap * tilesPerAxis - TILE.y;
  return { x: tileX * 8192, y: tileY * 8192 };
};

const runFixture = async () => {
  const parentElement = document.querySelector<HTMLElement>("main")!;
  let inFlight: ((timeMs: number) => void) | undefined;
  let scheduleRender = () => {};
  const viewHost = createSceneHost({
    container: parentElement,
    canvas: document.querySelector("canvas")!,
    background: [1, 0, 1],
    scheduleRender: () => scheduleRender(),
    onError: showError,
  });
  viewHost.setCamera(viewCamera);
  await viewHost.ready();
  let frameClock = 1000;
  const frameLoop = createFrameLoop({
    host: viewHost,
    requestFrame(onComplete) {
      inFlight = onComplete;
      return 1;
    },
    cancelFrame() {
      inFlight = undefined;
    },
    onError: showError,
  });
  scheduleRender = frameLoop.invalidate;
  window.addEventListener("pagehide", () => {
    frameLoop.dispose();
    viewHost.dispose();
  });

  const advanceFrame = () =>
    new Promise<void>((fulfill) => requestAnimationFrame(() => fulfill()));
  const step = async (timeMs: number) => {
    const onComplete = inFlight;
    inFlight = undefined;
    onComplete?.(timeMs);
    await viewHost.device()?.queue.onSubmittedWorkDone();
    await advanceFrame();
  };
  const waitUntilStable = async () => {
    for (;;) {
      if (inFlight) await step((frameClock += 16));
      else if (
        viewHost.resources.requests.stats().pending > 0 ||
        viewHost.resources.uploads.pending > 0
      ) {
        frameLoop.invalidate();
        await advanceFrame();
      } else return;
    }
  };

  const ctx = {
    id: "globe",
    frame: frameState,
    host: viewHost,
    signal: new AbortController().signal,
    onError: showError,
  } as unknown as SceneContentContext;
  const isMounted = await globe({
    geometry: { segments: 32 },
    maximumZoom: 16,
    terrain: terrainRgb({ url: "/dem/{z}/{x}/{y}.png", maxZoom: 12 }),
    imagery: [xyzImagery({ url: "/imagery/{z}/{x}/{y}.png", maxZoom: 16 })],
  }).mount(ctx);
  isMounted.setActive(true);
  const surface = isMounted.surface!;

  const atlasCapacity = Number(
    new URLSearchParams(location.search).get("glyphAtlas") ?? 0,
  );
  const fontGlyphs = atlasCapacity
    ? createGlyphAtlas({ initialSize: 32, maxSize: atlasCapacity })
    : createGlyphAtlas();
  const spriteImage = createSpriteAtlas();
  const intervals = createGlyphRanges({
    url: location.origin + "/vector/glyphs/{fontstack}/{range}.pbf",
    fetch: (href, init) => fetch(href, init),
    onError: showError,
  });
  await intervals.load(FONT_STACK, [32, 65, 66, 79, 97, 106, 1041, 1046, 1054]);
  if (!atlasCapacity)
    fontGlyphs.add(FONT_STACK, intervals.entries().next().value![1].values());
  spriteImage.add(
    await loadSprite({
      url: location.origin + "/vector/sprite/sprite",
      pixelRatio: 1,
      fetch: (href, init) => fetch(href, init),
    }),
  );
  const mapLayer = createSymbolLayer({
    device: viewHost.device,
    resources: viewHost.resources,
    glyphs: fontGlyphs,
    sprite: spriteImage,
    ...(atlasCapacity
      ? {
          glyph: (fontFamily: string, code: number) =>
            intervals.glyph(fontFamily, code),
        }
      : {}),
    onError: showError,
  });
  viewHost.addLayer(mapLayer);
  await waitUntilStable();

  const fontGlyph = (charCode: number): Glyph =>
    intervals.glyph(FONT_STACK, charCode)!;
  const metresPerPixelAt = (eastward: number, northward: number) => {
    const forward = viewCamera.forward;
    const depth =
      (eastward - viewCamera.eye[0]) * forward[0] +
      (northward - viewCamera.eye[1]) * forward[1] +
      -viewCamera.eye[2] * forward[2];
    return depth / viewCamera.projection.fy;
  };

  const getPlacement = (
    transition: Fade,
    time: number,
    captions: readonly FixtureLabel[] = LABELS,
  ): PlacementResult => {
    const rectangles: number[] = [];
    const mapSymbols: PlacedSymbol[] = [];
    const mapTile: TileId = TILE;
    captions.forEach((caption: FixtureLabel, itemIndex) => {
      const anchorPoint = tilePoint(caption.east, caption.north);
      const firstQuad = rectangles.length / QUAD_STRIDE;
      if (caption.kind === "icon") {
        const halfSize = (11 * caption.size) / 2;
        rectangles.push(
          anchorPoint.x,
          anchorPoint.y,
          0,
          0,
          -halfSize,
          -halfSize,
          2 * halfSize,
          2 * halfSize,
          -1,
        );
        mapSymbols.push({
          key: "icon" + itemIndex,
          layer: itemIndex,
          tile: mapTile,
          ...anchorPoint,
          icon: {
            name: caption.icon,
            size: caption.size,
            sdf: false,
            color: [0, 0, 0, 0],
            haloColor: [0, 0, 0, 0],
            haloWidth: 0,
            haloBlur: 0,
            firstQuad,
            quadCount: 1,
            fade: transition,
          },
        });
        return;
      }
      const scale = caption.size / 24;
      const codes = [...caption.text].map((char) => char.codePointAt(0)!);
      const total = codes.reduce(
        (sum, code) => sum + fontGlyph(code).metrics.advance,
        0,
      );
      let offsetBytes = -total / 2;
      const along = caption.angle ?? 0;
      const heading =
        caption.angle === undefined
          ? [0, 0]
          : [Math.cos(along), Math.sin(along)];
      const metres = metresPerPixelAt(caption.east, caption.north);
      for (const code of codes) {
        const { metrics: measurements } = fontGlyph(code);
        if (caption.angle === undefined) {
          if (measurements.width && measurements.height)
            rectangles.push(
              anchorPoint.x,
              anchorPoint.y,
              0,
              0,
              (offsetBytes + measurements.left - GLYPH_BORDER) * scale,
              (-12 - measurements.top - GLYPH_BORDER) * scale,
              (measurements.width + 2 * GLYPH_BORDER) * scale,
              (measurements.height + 2 * GLYPH_BORDER) * scale,
              code,
            );
        } else {
          const centre =
            (offsetBytes + measurements.advance / 2) * scale * metres;
          const east = caption.east + centre * Math.cos(along);
          const north = caption.north - centre * Math.sin(along);
          const position = tilePoint(east, north);
          if (measurements.width && measurements.height)
            rectangles.push(
              position.x,
              position.y,
              heading[0]!,
              heading[1]!,
              (measurements.left - GLYPH_BORDER - measurements.advance / 2) *
                scale,
              (-12 - measurements.top - GLYPH_BORDER) * scale,
              (measurements.width + 2 * GLYPH_BORDER) * scale,
              (measurements.height + 2 * GLYPH_BORDER) * scale,
              code,
            );
        }
        offsetBytes += measurements.advance;
      }
      mapSymbols.push({
        key: "text" + itemIndex,
        layer: itemIndex,
        tile: mapTile,
        ...anchorPoint,
        text: {
          fontStack: FONT_STACK,
          size: caption.size,
          alignment: caption.angle === undefined ? "viewport" : "line",
          firstQuad,
          quadCount: rectangles.length / QUAD_STRIDE - firstQuad,
          color: caption.color,
          haloColor: caption.halo,
          haloWidth: caption.haloWidth,
          haloBlur: caption.haloBlur,
          fade: transition,
        },
      });
    });
    return {
      symbols: mapSymbols,
      quads: Float32Array.from(rectangles),
      neededGlyphs: [],
      time,
      identities: new Map(),
    };
  };

  const place = (fade: Fade, captions?: readonly FixtureLabel[]) => {
    const { scenePoint: worldPoint } = createLabelProjection({
      frame: frameState,
      camera: viewCamera,
      heightAt: surface.groundHeightAt,
      heightRange: surface.groundHeightRange,
    });
    mapLayer.setPlacement(
      getPlacement(fade, fade.start || frameClock, captions),
      worldPoint,
    );
  };

  place({ from: 1, to: 1, start: 0 });
  await waitUntilStable();
  statusElement.dataset.residentBytes = String(mapLayer.residentBytes());
  statusElement.dataset.status = "shown";

  window.addEventListener("text", (evt) => {
    void (async () => {
      const content = (evt as CustomEvent<string>).detail;
      place({ from: 1, to: 1, start: 0 }, [atlasLabel(content)]);
      frameLoop.invalidate();
      await waitUntilStable();
      statusElement.dataset.glyphAtlasSize = String(fontGlyphs.size());
      statusElement.dataset.status = "text " + content;
    })().catch(showError);
  });
  window.addEventListener("reduce", () => {
    void (async () => {
      viewHost.setImageReductionFactor(2);
      await waitUntilStable();
      statusElement.dataset.status = "reduced";
    })().catch(showError);
  });
  window.addEventListener("restore-size", () => {
    void (async () => {
      viewHost.setImageReductionFactor(1);
      await waitUntilStable();
      statusElement.dataset.status = "restored";
    })().catch(showError);
  });
  window.addEventListener("fade", () => {
    void (async () => {
      const begin = frameClock + 16;
      place({ from: 0, to: 1, start: begin });
      // Start the clock at the first fade.
      do {
        frameLoop.invalidate();
        await step(begin);
      } while (viewHost.resources.uploads.pending > 0);
      frameClock = begin + 150;
      frameLoop.invalidate();
      await step(frameClock);
      statusElement.dataset.fading = String(mapLayer.fading(frameClock));
      statusElement.dataset.status = "half";
      await advanceFrame();
    })().catch(showError);
  });
  window.addEventListener("finish-fade", () => {
    void (async () => {
      frameClock += 150;
      frameLoop.invalidate();
      await waitUntilStable();
      statusElement.dataset.fading = String(mapLayer.fading(frameClock));
      statusElement.dataset.status = "faded";
    })().catch(showError);
  });
  window.addEventListener("rise", () => {
    void (async () => {
      viewHost.setCamera(cameraAt(6000));
      frameLoop.invalidate();
      await waitUntilStable();
      statusElement.dataset.status = "risen";
    })().catch(showError);
  });
  window.addEventListener("lose-device", () => {
    void (async () => {
      const gpuDevice = viewHost.device();
      if (!gpuDevice) throw new Error("WebGPU device unavailable");
      gpuDevice.destroy();
      await gpuDevice.lost;
      viewHost.requestDeviceReset();
      await viewHost.ready();
      frameLoop.invalidate();
      await waitUntilStable();
      statusElement.dataset.status = "recovered";
    })().catch(showError);
  });
};

void runFixture().catch(showError);
