# Module and worker contracts

One package includes the renderer-free `core`, `surface`, `points` and
`tiles3d` modules, the `webgpu` host and the public `scene` composition.
The `assets` subpath resolves hosted decoder workers and codec files.

| Subpath           | Responsibility                                  |
| ----------------- | ----------------------------------------------- |
| `/`               | Renderer-free core exports                      |
| `/core`           | Geometry, cameras and streamed-member contracts |
| `/surface`        | Renderer-free terrain and imagery               |
| `/surface/webgpu` | Surface rendering and picking                   |
| `/webgpu`         | vtk.js WebGPU host and frame loop               |
| `/scene`          | Streaming scene and content factories           |
| `/points`         | Point sources and decoder integration           |
| `/tiles3d`        | Tileset sources and decoder services            |
| `/assets`         | Decoder and codec URLs                          |

## Migrate from the vtk.js adapters

The streaming scene requires a browser with WebGPU. Build the vtk.js fork at
commit `6165f84aec9ec83f523992cfb8291b913c474f8a` identified in
[`vtkjs-fork.env`](../vtkjs-fork.env) and make its ESM build available as
`@kitware/vtk.js` in the consuming application.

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

Use `createStreamingScene` with a canvas and a WGS84-derived `SceneFrame`.
The scene owns the frame loop and accepts content from `globe`, `tileset3d`
and `copcPointCloud`. A member handle provides `ready`, `setVisible` and
`release`. Use `scene.stats()` and `scene.setBudgets()` for resource policy.

For lower-level integrations, `createSceneHost` can use an application
renderer and render window. Drive `host.render(tick)` from `createFrameLoop`.
Before rendering through a different frame scheduler, await `host.ready()`
once and track the in-flight count with `host.gpuTelemetry()`. Install
`createSurfaceMember` from `/surface` and `createSurfaceLayer` from
`/surface/webgpu` with `host.addMember`. The layer owns GPU resources and
exposes picking and clearance against its presented frame. Its `stats()`
reports selected and presented patch counts and any capacity excess. Clearance has no
elevation to use where terrain has never loaded.

Give orthometric terrain sources a geoid offset function. Surface geometry
and imagery keep their CPU data for picking and device recreation. The
surface cache tracks retained data and GPU allocation together.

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
const scene = await createStreamingScene({
  container,
  frame,
  memory: { cacheBytes: 512 * 1024 ** 2 },
});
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
