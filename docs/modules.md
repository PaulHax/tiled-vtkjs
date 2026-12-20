# Choosing a module

Start with `/scene` for a WebGPU viewer. Use the data modules to work
with terrain, maps, point clouds and tilesets independently of vtk.js.

| Subpath           | Responsibility                                  |
| ----------------- | ----------------------------------------------- |
| `/`               | Renderer-free core exports                      |
| `/core`           | Geometry, cameras and streamed-member contracts |
| `/surface`        | Renderer-free terrain and imagery               |
| `/surface/webgpu` | Surface rendering and picking                   |
| `/vector`         | MapLibre styling and vector tile decoding       |
| `/webgpu`         | vtk.js WebGPU host and frame loop               |
| `/scene`          | Streaming scene and content factories           |
| `/points`         | Point sources and decoder integration           |
| `/tiles3d`        | Tileset sources and decoder services            |
| `/assets`         | Decoder and codec URLs                          |

## Migrate from the vtk.js adapters

In a WebGPU app, install the ESM build of the
[pinned revision](../vtkjs-fork.env) as `@kitware/vtk.js`.

Create a scene with `createStreamingScene` from `tiled-vtkjs/scene` and
register each data source with `scene.add(...)`.

| Removed import                             | Replacement                                                                                                          |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `tiled-vtkjs/points/vtk`                   | Pass a COPC URL or Blob as `copcPointCloud({ url })`, or pass a custom point source as `copcPointCloud({ source })`. |
| `tiled-vtkjs/tiles3d/vtk`                  | Add `tileset3d({ url })` for mesh and Gaussian tilesets.                                                             |
| `tiled-vtkjs/tiles3d/gaussian-sort-worker` | Remove the sort worker import or URL. The scene orders Gaussian splats on the GPU.                                   |

Keep hosting the 3D Tiles decode worker and any codec assets required by
your tiles. Use `decodeAssets` from `tiled-vtkjs/assets` to supply hosted URLs to the
streaming scene. See [Workers and assets](#workers-and-assets).

## WebGPU scene

Create a scene with a canvas and a WGS84 `SceneFrame`. Add `globe`,
`tileset3d` or `copcPointCloud` immediately. Selection and requests can
start during device setup. Uploads and 3D Tiles texture negotiation wait
for the GPU.

Await `scene.ready()` for device limits, then read `scene.host.budgets()`.
Monitor demand with `scene.stats()` and adjust capacity with
`scene.setBudgets()`. Each member provides `ready`, `setVisible` and
`release`. Always dispose the scene, including after startup errors.

### Custom rendering

Give `createSceneHost` your renderer and render window. With
`createFrameLoop`, invalidations drive selection even while
`host.render(tick)` returns `null` during setup. A custom scheduler can
await `host.ready()` and track frames in flight via `host.gpuTelemetry()`.

Pair `createSurfaceMember` with `createSurfaceLayer` in `host.addMember`.
The layer manages GPU storage. Its `stats()` reports patch capacity,
selection and display counts. Picking and clearance follow the visible
surface. Clearance requires elevation data.

### Terrain

A `SurfaceDraw` identifies a tile, mesh window, bounds and skirt depth.
Siblings share their parent's mesh up to the finest elevation level.
At `maximumZoom`, a tile may use its own geometry.

Visible leaves request imagery and geometry together. Elevation requests
favor the root and visible ancestors spaced four levels apart, counting
back from the finest level. Offscreen leaves keep a drawable window
without issuing requests.

While elevation is missing, `provisional(tile, from)` uses the frame
origin height or samples the loaded ancestor above the gap. An ancestor
update rebuilds that patch. With a complete chain, prefer the geometry
tile, then the leaf, then the closest loaded ancestor. All can carry imagery.

Refinement uses the geometry tile's error. For `describe`, the
`HeightEnvelope` covers the underlying patch plus the data error,
bounded by the source height range.

To draw a whole patch manually, add an ID and colors to `patchDraw(patch)`
and pass the resulting `SurfaceEntry` to `setEntries`. Picks report both
tile and patch. For the finest available height, import `sampleTerrainHeight`
from `tiled-vtkjs/surface`. Pass the source, longitude and latitude in
radians, then the abort signal. Heights are meters above the ellipsoid.

### Configure rendering

- `pipelineCompileMode` defaults to `"sync"`. Choose `"async"` to skip
  unfinished pipelines at startup. Frames report `pipelinesPending` and
  redraw as compilation finishes. After the first complete frame, new
  variants compile synchronously until device replacement.
  `host.readColorPixels()` waits for a complete frame.
- `eyeDomeLighting` shades depth edges in opaque clouds, terrain and
  meshes. Defaults are `strength: 1`, `radius: 1` canvas pixel and
  `neighbourCount: 8`. Use `setEyeDomeLighting` on the scene or host.
  Pass `undefined` to turn it off.
- `host.setInteractionLimits({ maxSplats, maxPatches })`
  limits refinement without changing canvas size, cache capacity or splat
  opacity thresholds. Call it without arguments to restore detail.
- The default splat renderer uses the same 1/255 alpha cutoff at rest and
  during navigation. Set `splatQuality: { keyBits: 16, alphaCutoff: 8 / 255 }`
  to trim more faint edges and reduce overdraw. Exact sorting defaults to a zero cutoff.

## Add a vector map

Append `vectorBasemap` to the globe imagery list. Later entries paint
over earlier ones. Remove the style background to reveal imagery below.

```ts
import { vectorBasemap, globe } from "tiled-vtkjs/scene";

const style = "https://tiles.openfreemap.org/styles/positron";
const map = vectorBasemap({ style });
scene.add(globe({ imagery: [map] }));
```

The globe resolves `ready` after style compilation. Workers decode and
tessellate tiles. The GPU paints backgrounds, fills and lines into imagery
pages, reusing the finest available data beyond the source zoom limit.
Raster and vector maps share budgets, fallback, fades and device recovery.

A style URL permits requests to its own origin. List other TileJSON, tile,
glyph and sprite origins in `allowedOrigins`. Set per-origin headers and
query parameters in `requestRules`. Requests omit credentials and block
redirects.

Raster options apply to vector maps. Defaults are `tileSize: 512`,
`maxZoom: 22`, `maximumTiles: 128` and `texelUnits: "device"`.
Use `targetTexelSize` to set density.

Read credits with `scene.attributions()`. Check a style with `inspectStyle`
before mounting. For unsupported paths and reasons, use `onUnsupported`
or `scene.stats().unsupportedStyleFeatures`. Custom surfaces can import
`loadStyle` and `createVectorImagery` from `/vector`.

### Style support

| Style layer  | Paint                                                                                                                                      | Layout                                                                        |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `background` | `background-opacity`, `background-color`                                                                                                   | `visibility`                                                                  |
| `fill`       | `fill-opacity`, `fill-color`, `fill-antialias`, `fill-outline-color`, `fill-translate`                                                     | `visibility`                                                                  |
| `line`       | `line-width`, `line-color`, `line-opacity`, `line-dasharray`                                                                               | `line-cap`, `line-join`, `line-miter-limit`, `line-round-limit`, `visibility` |
| `symbol`     | `text-color`, `text-halo-color`, `text-halo-width`, `text-halo-blur`, `icon-color`, `icon-halo-color`, `icon-halo-width`, `icon-halo-blur` | See Place text and icons                                                      |

Supply one vector source with `tiles` or a TileJSON `url`. Filters and
zoom-dependent paint support expressions and legacy functions. Dash
arrays accept up to four lengths. Leave other properties at defaults.

### Place text and icons

Set `labels: false` to omit symbols. Labels use the visible tiles' paint
zoom. Covering the terrain anchor with opaque geometry hides the entire
label. Line text stays upright as the view rotates. Fades last 300 ms.

Placement follows camera and tile changes at most once every 300 ms.
It reuses layouts and visits nearby cells in each layer's zoom range.
The frame budget is about 2 ms, with extra time to finish a feature.
`stats().settled` includes placement, glyphs and sprites.

Visible symbols follow the style's origin policy. For a font stack
returning 404 or 204, each glyph comes from the first font that supplies
it. Missing text or icons trigger `onError` and stay hidden.

The globe's `ready` result provides one `labels` entry per vector layer.
Use `stats()` and `residentBytes()` to monitor it. Each atlas starts at
1 MiB. At 16 MiB the glyph atlas can rebuild from visible labels to free
space. Overflow calls `onError`.

Choose `point`, `line` or `line-center` for `symbol-placement`.

- Set spacing and draw order with `symbol-spacing` and `symbol-sort-key`.
- Choose text with `text-field`, `text-transform`, `text-font` and `text-size`.
- Control wrapping and shaping with `text-letter-spacing`, `text-line-height`,
  `text-max-width`, `text-max-angle` and `text-justify`.
- Position text with `text-anchor`, `text-offset`, `text-keep-upright` and
  `text-rotation-alignment`.
- For icons, set `icon-image`, `icon-anchor`, `icon-offset`, `icon-size` and
  `icon-rotation-alignment`.
- Text collision settings are `text-padding`, `text-allow-overlap`,
  `text-ignore-placement` and `text-optional`. Icons have their own
  `icon-padding`, `icon-allow-overlap`, `icon-ignore-placement` and `icon-optional`.

### Limits

- Replace a style by mounting a new globe. Additional sources produce
  warnings and their layers stay hidden.
- Server glyphs follow logical order. Shaping, bidirectional layout,
  local CJK rendering, variable anchors, writing mode, text pitch and
  icon text fit are unavailable. SDF icons take the style color and
  halo. Other icons use sprite colors.
- Line segments join within one data tile. Data zoom sets text fields,
  fonts, transforms, symbol order, line caps, joins and limits. Layout
  changes above the source zoom limit produce warnings.
- Feature-dependent fill and line paint evaluates with empty properties
  and reports a warning. Antialiased fills use a one-pixel border in
  the outline or fill color.
- The nearest ground sets Mercator zoom for the entire tile. Quarter
  levels trigger a repaint within the upload budget. Whole levels
  change source data. Keep the old image until the replacement arrives.
  `farImageryFalloff` reduces detail toward the horizon.
- Unsupported styles include line gaps, blur, offsets, viewport-relative
  fill translation, patterns, circles, raster layers, hillshade and
  extrusions.

## Format services and lifetime

The scene owns a shared worker pool for 3D Tiles. Releasing a member cancels
its requests and releases its cache entries. Releasing the scene disposes the
workers, the frame loop and the renderer. Hiding a member withdraws its demand
and keeps reusable tiles in the shared cache while there is room.

### Inspect a tileset

Use `inspectTileset` from `tiled-vtkjs/tiles3d` to check what a tileset
requires before adding it to a scene.

```js
import { inspectTileset } from "tiled-vtkjs/tiles3d";

const report = await inspectTileset({
  url: "https://example.com/tiles/tileset.json",
  workerUrl: new URL("/assets/tiles3dDecodeWorker.classic.js", location.href),
});
```

The URL identifies the root document. The decode worker reads that document
and samples content from the tileset's origin. It uses Range requests when
the content shares the worker's origin and bounds the streamed prefix when
the origins differ. The report lists asset version, sampled formats,
refinement and subdivision modes, glTF extensions, and unsupported
features by document path. The worker identifies each sampled content by its bytes. Check `truncated` for incomplete
coverage. A malformed document or content header rejects with a
`TilesetValidationError` carrying its path and reason. Pass an `AbortSignal` to
cancel inspection.

Once a tileset is rendering, read `ignoredExtensions` from the scene or
member `stats()` to see which optional glTF extensions were ignored in
the currently selected content.

### Load an external tileset

Use `tileset3d({ url })` with a 3D Tiles 1.0 or 1.1 document. Content URLs
resolve relative to the document that declares them. The scene loads nested
tilesets when selection reaches them and recognizes content from the response
bytes. Mixed additive and replacement branches, multiple contents, and
request volumes are supported. If an additive cut exceeds the cache budget,
the member reports `memoryLimited` and draws the admitted coarse coverage.

Requests stay on the root document origin unless you name additional
`allowedOrigins`. Set `restrictContentToRoot: true` to confine content to the
root document directory. A reference keeps its authored query. A same-origin
request also inherits missing query fields from its owning document. Request
rules can add or replace headers and query fields for an exact origin.
Redirects are refused and requests omit ambient credentials. A mounted
member can replace its request rules without opening the tileset again.

### Read features on pick

Set `pickMetadata: true` in the `tileset3d` source options. Mesh and point
hits can carry `feature: { id, properties }`. Vertex feature IDs and glTF property
tables use the same result as legacy batch tables. A picked 64-bit integer
outside the safe JavaScript range is returned as a decimal string. The
scene reports authored credits for drawn content independently of this
setting. Use `extras.attribution` for text or `{ text, url }` credits in a
tileset document.

### Load a Cesium ion asset

Resolve a 3D Tiles asset with the Cesium ion REST API, then pass its returned
URL and asset-scoped access token to the scene. Display the required credits
returned for that asset. [Cesium ion REST API](https://cesium.com/learn/ion/rest-api)

```ts
const response = await fetch(
  `https://api.cesium.com/v1/assets/${assetId}/endpoint`,
  { headers: { Authorization: `Bearer ${ionAccessToken}` } },
);
if (!response.ok) throw new Error("The asset endpoint could not be opened");
const endpoint = await response.json();
const assetOrigin = new URL(endpoint.url).origin;
const makeRules = (token: string) => ({
  [assetOrigin]: { headers: { Authorization: `Bearer ${token}` } },
});
const member = await scene.add(
  tileset3d({
    url: endpoint.url,
    requestRules: makeRules(endpoint.accessToken),
  }),
).ready;
```

When the asset token expires, ask the API for a fresh endpoint response.
Call `member.setRequestRules(makeRules(next.accessToken))` when the endpoint
URL is the same. If the URL changes, open the new URL with the new rules.

### Load Google Photorealistic 3D Tiles

Create a Google session in application state and pass it to each view using
the same Map Tiles API key. Keep the session when a view closes or resets
its camera. Dispose it when the application stops using Google Maps or
changes keys.

```ts
import {
  createGooglePhotorealisticSession,
  googlePhotorealisticTiles,
} from "tiled-vtkjs/scene";

const googleSession = createGooglePhotorealisticSession();
const google = scene.add(
  googlePhotorealisticTiles({ session: googleSession, apiKey }),
);
await google.ready;
const rootRequests = googleSession.stats().rootRequests;
```

The scene displays the Google Maps mark and the credits for its drawn
Google tiles. The same credits appear in the scene attribution list.
Tile requests use browser HTTP caching as directed by Google. Browser
requests send an origin-only referrer for website-restricted keys.
[Map Tiles API policies](https://developers.google.com/maps/documentation/tile/policies)
[Google Maps API security guidance](https://developers.google.com/maps/api-security-best-practices)

The opt-in live check uses `GOOGLE_MAPS_API_KEY`. Run
`node test/reference-viewers/google-photorealistic-live.mjs` after
building the library. It opens an attributed interactive view and reports
the number of root requests, capped at two.

## Memory policy

Set retained tile storage with the scene's memory option.

```js
const memory = { cacheBytes: 512 * 1024 ** 2 };
const scene = createStreamingScene({ container, frame, memory });
```

Each view owns its resource pipeline and cache. The cache accounts for
managed CPU payloads and GPU residency entries, and keeps the currently used
entries through a frame. The renderer also allocates backing storage in
pages and slabs. Read the managed charge from `scene.stats().cacheBytes`
and the configured budget from `scene.stats().cacheLimitBytes`. If keeping
the current frame and its pending replacements resident exceeds the budget,
`scene.stats().cacheOverageBytes` reports the excess and
`scene.stats().cacheBytesByMember` reports the managed charge by scene member
ID. Read the streamed renderer's allocated backing from
`scene.stats().gpuBackingBytes`. The backing estimate includes unused slots
in live pages and slabs. An empty mesh slab is released as soon as its last
range is evicted. Content count budgets constrain LOD selection. The frame
loop separately budgets uploads.

## Workers and assets

`/points/copc-worker` exports `serveCopcTileSourceWorker`, an endpoint function.
A host creates a module-worker wrapper importing and invoking it, supplies that
worker factory to `createCopcWorkerTileSource`, and passes `lazPerfWasmUrl`.
The source owns and disposes the workers it creates. `laz-perf.wasm` is resolved
from the laz-perf dependency and staged by the host.

`/tiles3d/decode-worker` resolves to the classic executable IIFE. It is an asset,
not an importable ES module. The decoder pool can locate the adjacent worker in
the flat package output. Bundled applications should stage it explicitly and
pass `workerUrl` so asset bases and content security policy belong to the host.

The codec exports are:

- `/tiles3d/codecs/draco_wasm_wrapper.js`
- `/tiles3d/codecs/draco_decoder.wasm`
- `/tiles3d/codecs/basis_encoder.js`
- `/tiles3d/codecs/basis_encoder.wasm`

Resolve these exports in Node with `import.meta.resolve` and copy their bytes
to the host's static asset directory. A bundler can resolve them as URL assets
(for example Vite's `?url`). Inject the resulting same-origin URLs through the
member configuration's `wasm: DecodeWasmUrls`. The worker disables remote codec
defaults; Draco and Basis payloads need those explicit URLs. Uncompressed GLB
decoding needs no codec assets. Codec files and the worker must be served from
the same verified package version, without substituting a stale built worker.

## Exports, declarations and qualification

Every JavaScript API export has a matching declaration target. Declarations
retain the core/points/tiles3d structure, while runtime library chunks remain
flat to preserve the decoder pool's adjacent-worker URL. The package contains
source/declarations/maps, the workers/codecs, the VTK revision file and the
source-contract fixture. Examples, generated fixtures and replay tooling do
not become published workspace packages.

`npm run verify:boundaries` checks source imports, including type-only
references. `npm run verify:package` packs the built artifact, installs it into
a separate consumer, checks public declarations and bundle graphs, and renders
with the pinned VTK build in headless Chromium. The fixture exercises point
rendering/picking, controlled mesh replacement, shared budgets/scheduling,
actual GLB worker decoding, and disposal. It runs headless WebGPU on a software
adapter for correctness.

The mesh reader remains limited to the [documented supported 3D Tiles
profile](../README.md#supported-3d-tiles-profile). Scene-streaming naming does
not expand format support.
