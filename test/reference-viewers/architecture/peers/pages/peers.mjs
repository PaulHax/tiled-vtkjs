// Peer viewers driven by the shared camera route. Each exposes window.bench:
//   setPose(pose), cameraEcef(), paints[], gpuInfo(), enableInput(on)
import { poseToEcef, geodeticToEcef, enuBasis, SCENES } from "../track.mjs";

const params = new URLSearchParams(location.search);
const viewerName = params.get("viewer");
const sceneName = params.get("scene");
const W = Number(params.get("w") ?? innerWidth);
const H = Number(params.get("h") ?? innerHeight);
const LEFT = Number(params.get("x") ?? 0);
const TOP = Number(params.get("y") ?? 0);
const backend = params.get("backend") ?? "webgpu";
const scene = SCENES[sceneName];
const FOVY = Number(params.get("fovy") ?? 2 * Math.atan(1 / 3)); // MapLibre uses 2*atan(1/3)
const container = document.querySelector("#viewer");
Object.assign(container.style, {
  left: LEFT + "px",
  top: TOP + "px",
  width: W + "px",
  height: H + "px",
});
const epoch = () => performance.timeOrigin + performance.now();
const paints = [];
const publishIdle = (idle) => {
  const pending = String(!idle);
  if (container.dataset.scenePending !== pending)
    container.dataset.scenePending = pending;
};
const errors = [];
addEventListener("error", (e) => errors.push(String(e.message)));
addEventListener("unhandledrejection", (e) => errors.push(String(e.reason)));

const USGS =
  "/p/https/basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}";
const TERRARIUM =
  "/p/https/s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png";
const CITY = "/gaussian-city/tileset.json";
// Peers read Terrarium heights as given (orthometric) and place the target there.
const heightOffset = sceneName === "terrain" ? -scene.geoidN : 0;

const glInfo = (gl) => {
  if (!gl) return null;
  const ext = gl.getExtension("WEBGL_debug_renderer_info");
  return {
    api: gl instanceof WebGL2RenderingContext ? "WebGL2" : "WebGL",
    vendor: ext
      ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL)
      : gl.getParameter(gl.VENDOR),
    renderer: ext
      ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)
      : gl.getParameter(gl.RENDERER),
  };
};
const gpuAdapterInfo = (device) => {
  const i = device?.adapterInfo;
  return i
    ? {
        api: "WebGPU",
        vendor: i.vendor,
        architecture: i.architecture,
        device: i.device,
        description: i.description,
        isFallbackAdapter: i.isFallbackAdapter,
      }
    : null;
};

async function mapLibre() {
  const { Map: MLMap, setWorkerUrl } = await import("maplibre-gl");
  setWorkerUrl("/maplibre/maplibre-gl-worker.mjs");
  const map = new MLMap({
    container,
    pixelRatio: Number(params.get("dpr") ?? 1),
    attributionControl: false,
    centerClampedToGround: false,
    maxPitch: 85,
    renderWorldCopies: false,
    fadeDuration: 300,
    style: {
      version: 8,
      sources: {
        imagery: { type: "raster", tiles: [USGS], tileSize: 256, maxzoom: 16 },
        dem: {
          type: "raster-dem",
          tiles: [TERRARIUM],
          tileSize: 256,
          maxzoom: 12,
          encoding: "terrarium",
        },
      },
      terrain: { source: "dem", exaggeration: 1 },
      layers: [
        {
          id: "bg",
          type: "background",
          paint: { "background-color": "#000000" },
        },
        { id: "imagery", type: "raster", source: "imagery" },
      ],
    },
    center: [scene.fit.lon, scene.fit.lat],
    zoom: 12,
  });
  publishIdle(false);
  map.on("render", () => paints.push(epoch()));
  map.on("movestart", () => publishIdle(false));
  map.on("dataloading", () => publishIdle(false));
  map.on("idle", () => publishIdle(true));
  map.on("error", (e) => errors.push(String(e.error?.message ?? e.error)));
  await new Promise((r) => map.once("load", r));
  const zoomFor = (p) =>
    Math.log2(
      (H * 1.5 * 2 * Math.PI * 6378137 * Math.cos((p.lat * Math.PI) / 180)) /
        (512 * p.range),
    );
  return {
    name: "maplibre",
    setPose(p) {
      map.jumpTo({
        center: [p.lon, p.lat],
        zoom: zoomFor(p),
        pitch: p.tilt,
        bearing: p.heading,
        elevation: p.h + heightOffset,
      });
    },
    cameraEcef() {
      // Inverse of zoomFor/jumpTo: eye at the zoom's range from the centre, along pitch and bearing.
      const c = map.getCenter();
      const range =
        (H * 1.5 * 2 * Math.PI * 6378137 * Math.cos((c.lat * Math.PI) / 180)) /
        (512 * 2 ** map.getZoom());
      const target = geodeticToEcef(
        c.lng,
        c.lat,
        map.getCenterElevation?.() ?? 0,
      );
      const p = (map.getPitch() * Math.PI) / 180,
        b = (map.getBearing() * Math.PI) / 180;
      const { east, north, up } = enuBasis(c.lng, c.lat);
      const e = -range * Math.sin(p) * Math.sin(b),
        n = -range * Math.sin(p) * Math.cos(b),
        u = range * Math.cos(p);
      const eye = target.map(
        (t, i) => t + e * east[i] + n * north[i] + u * up[i],
      );
      return { eye, target };
    },
    surfaceCounts() {
      const { tileManager, meshSize } = map.terrain;
      const renderTiles = tileManager._renderableTilesKeys.length;
      return {
        renderTiles,
        imageryTiles: map.style.tileManagers.imagery.getRenderableIds().length,
        meshSegments: meshSize,
        pixelRatio: map.getPixelRatio(),
      };
    },
    gpuInfo: () =>
      glInfo(map.painter?.context?.gl ?? map.getCanvas().getContext("webgl2")),
    enableInput(on) {
      for (const h of [
        "scrollZoom",
        "dragPan",
        "dragRotate",
        "keyboard",
        "doubleClickZoom",
        "touchZoomRotate",
      ])
        if (on) map[h].enable();
        else map[h].disable();
    },
    settings: {
      renderer: "MapLibre GL JS WebGL2",
      pixelRatio: 1,
      fadeDurationMs: 300,
      imagery: "USGS 256 px tiles z0-16",
      terrain: "Terrarium z<=12",
    },
  };
}

async function cesium() {
  globalThis.CESIUM_BASE_URL = "/cesium/";
  await new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "/cesium/Cesium.js";
    s.onload = resolve;
    s.onerror = reject;
    document.head.appendChild(s);
  });
  const C = globalThis.Cesium;
  const scheme = new C.WebMercatorTilingScheme();
  let widget, tileset;
  if (sceneName === "terrain") {
    const grid = 33,
      size = 256,
      maxZoom = 12;
    const cache = new Map();
    const load = (x, y, z) => {
      const id = `${z}/${x}/${y}`;
      if (!cache.has(id))
        cache.set(
          id,
          (async () => {
            const r = await fetch(
              TERRARIUM.replace("{z}", z).replace("{x}", x).replace("{y}", y),
            );
            if (!r.ok) throw new Error("terrain HTTP " + r.status);
            const bitmap = await createImageBitmap(await r.blob());
            const ctx = new OffscreenCanvas(size, size).getContext("2d", {
              willReadFrequently: true,
            });
            ctx.drawImage(bitmap, 0, 0);
            const rgba = ctx.getImageData(0, 0, size, size).data;
            return Float32Array.from(
              { length: size * size },
              (_, i) =>
                rgba[i * 4] * 256 +
                rgba[i * 4 + 1] +
                rgba[i * 4 + 2] / 256 -
                32768,
            );
          })(),
        );
      return cache.get(id);
    };
    const prepare = async (x, y, z) => {
      const n = 2 ** z;
      const near = new Map();
      await Promise.all(
        [-1, 0, 1].flatMap((dx) =>
          [-1, 0, 1].map(async (dy) => {
            const row = y + dy;
            if (row < 0 || row >= n) return;
            near.set(dx + "/" + dy, await load((x + dx + n) % n, row, z));
          }),
        ),
      );
      const own = near.get("0/0");
      const clamp = (v) => Math.max(0, Math.min(size - 1, v));
      const sample = (c, r) => {
        const dx = Math.floor(c / size),
          dy = Math.floor(r / size);
        const t = near.get(dx + "/" + dy);
        return t
          ? t[(r - dy * size) * size + c - dx * size]
          : own[clamp(r) * size + clamp(c)];
      };
      const heights = new Float32Array(grid * grid);
      for (let row = 0; row < grid; row++) {
        const py = (row / (grid - 1)) * size - 0.5,
          iy = Math.floor(py),
          ty = py - iy;
        for (let col = 0; col < grid; col++) {
          const px = (col / (grid - 1)) * size - 0.5,
            ix = Math.floor(px),
            tx = px - ix;
          heights[row * grid + col] =
            sample(ix, iy) * (1 - tx) * (1 - ty) +
            sample(ix + 1, iy) * tx * (1 - ty) +
            sample(ix, iy + 1) * (1 - tx) * ty +
            sample(ix + 1, iy + 1) * tx * ty;
        }
      }
      return heights;
    };
    const terrain = new C.CustomHeightmapTerrainProvider({
      width: grid,
      height: grid,
      tilingScheme: scheme,
      callback: prepare,
    });
    terrain.getTileDataAvailable = (x, y, z) => z <= maxZoom;
    widget = new C.CesiumWidget(container, {
      baseLayer: false,
      terrainProvider: terrain,
      skyBox: false,
      skyAtmosphere: false,
      creditContainer: document.createElement("div"),
      msaaSamples: 1,
    });
    const g = widget.scene.globe;
    g.baseColor = C.Color.BLACK;
    g.showGroundAtmosphere = false;
    g.enableLighting = false;
    g.imageryLayers.addImageryProvider(
      new C.UrlTemplateImageryProvider({
        url: USGS,
        tilingScheme: scheme,
        tileWidth: 256,
        tileHeight: 256,
        maximumLevel: 16,
      }),
    );
  } else {
    widget = new C.CesiumWidget(container, {
      baseLayer: false,
      globe: false,
      skyBox: false,
      skyAtmosphere: false,
      creditContainer: document.createElement("div"),
      msaaSamples: 1,
    });
    tileset = widget.scene.primitives.add(
      await C.Cesium3DTileset.fromUrl(CITY, { maximumScreenSpaceError: 16 }),
    );
  }
  const { scene: s, camera } = widget;
  s.backgroundColor = C.Color.BLACK;
  s.fog.enabled = false;
  s.sun = undefined;
  s.moon = undefined;
  publishIdle(false);
  let moving = false;
  camera.moveStart.addEventListener(() => {
    moving = true;
    publishIdle(false);
  });
  camera.moveEnd.addEventListener(() => {
    moving = false;
  });
  s.postRender.addEventListener(() => {
    paints.push(epoch());
    publishIdle(
      !moving && (tileset ? tileset.tilesLoaded : s.globe.tilesLoaded),
    );
  });
  s.renderError.addEventListener((_s, e) => errors.push(String(e)));
  widget.resize();
  const aspect = s.canvas.width / s.canvas.height;
  camera.frustum.fov = 2 * Math.atan(Math.tan(FOVY / 2) * Math.max(1, aspect));
  s.screenSpaceCameraController.enableInputs = false;
  return {
    name: "cesium",
    setPose(p) {
      publishIdle(false);
      const c = poseToEcef(p, heightOffset);
      camera.setView({
        destination: new C.Cartesian3(...c.eye),
        orientation: {
          direction: new C.Cartesian3(...c.forward),
          up: new C.Cartesian3(...c.up),
        },
      });
    },
    cameraEcef: () => {
      const e = camera.positionWC,
        d = camera.directionWC;
      return { eye: [e.x, e.y, e.z], forward: [d.x, d.y, d.z] };
    },
    gpuInfo: () => glInfo(s.context._gl),
    enableInput(on) {
      s.screenSpaceCameraController.enableInputs = on;
    },
    settings: {
      renderer: "CesiumJS WebGL2",
      version: C.VERSION,
      maximumScreenSpaceError: tileset ? 16 : s.globe.maximumScreenSpaceError,
      resolutionScale: widget.resolutionScale,
      msaa: 1,
    },
  };
}

async function three() {
  const T = await import("three");
  const { TilesRenderer, GlobeControls } = await import("3d-tiles-renderer");
  const plugins = await import("3d-tiles-renderer/plugins");
  let renderer;
  if (backend === "webgpu") {
    const { WebGPURenderer } = await import("three/webgpu");
    renderer = new WebGPURenderer({
      antialias: false,
      alpha: false,
      reversedDepthBuffer: true,
    });
    await renderer.init();
    if (!renderer.backend.isWebGPUBackend)
      throw new Error("three fell back from WebGPU");
  } else {
    renderer = new T.WebGLRenderer({
      antialias: false,
      logarithmicDepthBuffer: true,
    });
  }
  renderer.setPixelRatio(1);
  renderer.setSize(W, H);
  renderer.setClearColor(0x000000, 1);
  container.append(renderer.domElement);
  const s3 = new T.Scene();
  // Ambient-only Lambert preserves terrain displacement without directional shading.
  if (sceneName === "terrain") s3.add(new T.AmbientLight(0xffffff, Math.PI));
  const camera = new T.PerspectiveCamera((FOVY * 180) / Math.PI, W / H, 1, 1e6);
  // Local east-north-up frame at the scene's fit target keeps float precision.
  const o = scene.fit;
  const origin = geodeticToEcef(o.lon, o.lat, 0);
  const { east, north, up } = enuBasis(o.lon, o.lat);
  const toLocal = new T.Matrix4().set(
    east[0],
    east[1],
    east[2],
    -(east[0] * origin[0] + east[1] * origin[1] + east[2] * origin[2]),
    north[0],
    north[1],
    north[2],
    -(north[0] * origin[0] + north[1] * origin[1] + north[2] * origin[2]),
    up[0],
    up[1],
    up[2],
    -(up[0] * origin[0] + up[1] * origin[1] + up[2] * origin[2]),
    0,
    0,
    0,
    1,
  );
  const toEcef = toLocal.clone().invert();
  const tiles = new TilesRenderer(sceneName !== "terrain" ? CITY : undefined);
  let drape, splats;
  let errorTarget;
  if (sceneName === "terrain") {
    tiles.registerPlugin(
      new plugins.TerrariumMeshPlugin({
        url: TERRARIUM,
        tileDimension: 256,
        maxZoom: 12,
        projection: "ellipsoid",
        unlit: false,
      }),
    );
    drape = new plugins.ImageOverlayPlugin({
      renderer,
      overlays: [
        new plugins.XYZTilesOverlay({
          url: USGS,
          levels: 17,
          tileDimension: 256,
          projection: "EPSG:3857",
        }),
      ],
    });
    tiles.registerPlugin(drape);
    errorTarget = Number(params.get("errorTarget") ?? 2);
  } else {
    const { GaussianSplatPlugin } =
      await import("3d-tiles-rendererjs-3dgs-plugin");
    const { GaussianSplatRenderer } = await import("gaussian-splat-lite");
    tiles.registerPlugin(new plugins.TilesFadePlugin());
    tiles.registerPlugin(new GaussianSplatPlugin());
    splats = new GaussianSplatRenderer({ renderer });
    s3.add(splats);
    errorTarget = Number(params.get("errorTarget") ?? 16);
  }
  tiles.errorTarget = errorTarget;
  tiles.group.matrixAutoUpdate = false;
  tiles.group.matrix.copy(toLocal);
  tiles.group.updateMatrixWorld(true);
  tiles.setCamera(camera);
  tiles.setResolution(camera, new T.Vector2(W, H));
  tiles.addEventListener("load-error", (e) =>
    errors.push(String(e.error?.message ?? e.error) + " " + e.url),
  );
  s3.add(tiles.group);
  let controls = null;
  const clock = new T.Clock();
  renderer.setAnimationLoop(() => {
    if (controls) controls.update(clock.getDelta());
    camera.updateMatrixWorld();
    tiles.update();
    renderer.render(s3, camera);
    paints.push(epoch());
  });
  const v = (a) => new T.Vector3(...a);
  return {
    name: "three",
    setPose(p) {
      const c = poseToEcef(p, heightOffset);
      camera.position.copy(v(c.eye).applyMatrix4(toLocal));
      camera.up.copy(v(c.up).transformDirection(toLocal));
      camera.lookAt(v(c.target).applyMatrix4(toLocal));
      camera.near = Math.max(
        0.5,
        (c.range ?? Math.hypot(...c.eye.map((e, i) => e - c.target[i]))) / 200,
      );
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld();
    },
    cameraEcef() {
      const e = camera.position.clone().applyMatrix4(toEcef);
      const d = camera
        .getWorldDirection(new T.Vector3())
        .transformDirection(toEcef);
      return { eye: e.toArray(), forward: d.toArray() };
    },
    debug() {
      const meshes = [];
      tiles.group.traverse((o) => {
        if (o.isMesh && meshes.length < 4) {
          o.geometry.computeBoundingSphere();
          const sph = o.geometry.boundingSphere
            .clone()
            .applyMatrix4(o.matrixWorld);
          meshes.push({
            visible: o.visible,
            material: o.material?.type,
            map: !!o.material?.map,
            center: sph.center.toArray().map(Math.round),
            r: Math.round(sph.radius),
            count: o.geometry.attributes.position?.count,
          });
        }
      });
      let n = 0;
      tiles.group.traverse((o) => {
        if (o.isMesh) n++;
      });
      return {
        meshes: n,
        sample: meshes,
        cam: camera.position.toArray().map(Math.round),
        near: camera.near,
        far: camera.far,
        dir: camera.getWorldDirection(new T.Vector3()).toArray(),
        stats: tiles.stats,
        visibleTiles: tiles.visibleTiles?.size,
        loadProgress: tiles.loadProgress,
        info: renderer.info?.render,
      };
    },
    gpuInfo: () =>
      renderer.backend?.isWebGPUBackend
        ? gpuAdapterInfo(renderer.backend.device)
        : glInfo(renderer.getContext()),
    enableInput(on) {
      if (on && !controls) {
        controls = new GlobeControls(s3, camera, renderer.domElement);
        controls.setEllipsoid(tiles.ellipsoid, tiles.group);
        controls.enableDamping = true;
      }
      if (controls) controls.enabled = on;
    },
    settings: {
      renderer:
        "three " +
        T.REVISION +
        (renderer.backend?.isWebGPUBackend
          ? " WebGPURenderer"
          : " WebGLRenderer"),
      errorTarget,
      pixelRatio: 1,
      fade: sceneName !== "terrain" ? "TilesFadePlugin" : "none",
      controls: "GlobeControls enableDamping=true (input run only)",
    },
  };
}

const factories = { maplibre: mapLibre, cesium, three };
try {
  const v = await factories[viewerName]();
  window.bench = { ...v, paints, errors, ready: true };
} catch (error) {
  errors.push(String(error?.stack ?? error));
  window.bench = { ready: false, errors, paints };
}
