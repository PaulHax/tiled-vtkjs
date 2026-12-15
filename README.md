# tiled-vtkjs

Adaptive level of detail for large 3D datasets in
[vtk.js](https://kitware.github.io/vtk-js/).

**Status: early development.** APIs are provisional and will change without
notice.

**Gaussian loading is experimental and not production-ready.** See the
[Gaussian profiles and limitations](./docs/gaussian-splats.md).

## What it is

A WebGPU streaming runtime for terrain with imagery, COPC point clouds and
3D Tiles 1.1 meshes and Gaussian splats in vtk.js. A scene owns the frame loop,
selection, request lanes, residency cache and upload queue. Content providers
supply tiles and their bounds. GPU layers draw the selected surface patches,
indexed mesh ranges, point pages and splat pages.

Previously published as `pointcloud-lod`; this repository uses the `tiled-vtkjs`
identity and format-specific entry points.

## Install

```bash
npm install tiled-vtkjs
```

### Modules and renderer requirements

Scenes stream terrain, imagery, 3D Tiles and point clouds into a vtk.js
WebGPU view. Renderer-free code owns source data and selection. The surface
renderer uses camera-relative geometry and texture-array pages.

| Import                              | Public API                                                                         |
| ----------------------------------- | ---------------------------------------------------------------------------------- |
| `tiled-vtkjs/scene`                 | Streaming scene, navigation, sources and attribution                               |
| `tiled-vtkjs/surface`               | Renderer-free terrain and imagery                                                  |
| `tiled-vtkjs/surface/webgpu`        | Surface render layer                                                               |
| `tiled-vtkjs/vector`                | Vector tiles and MapLibre styling                                                  |
| `tiled-vtkjs/assets`                | Local decode-worker and codec URLs                                                 |
| `tiled-vtkjs` or `tiled-vtkjs/core` | Geometry and low-level scene contracts                                             |
| `tiled-vtkjs/points`                | Point sources, progressive ordering and picking contracts                          |
| `tiled-vtkjs/points/copc-worker`    | COPC module-worker endpoint                                                        |
| `tiled-vtkjs/tiles3d`               | Supported tileset profile/configuration, decoder pool/types and coordinate helpers |
| `tiled-vtkjs/tiles3d/decode-worker` | Executable classic decoder worker artifact                                         |
| `tiled-vtkjs/tiles3d/codecs/*`      | Draco and Basis JavaScript/WASM assets                                             |

These subpaths isolate browser bundles. A core bundle has no format, codec or
VTK imports; each format's neutral entry excludes VTK and the other format.
Installation still includes both formats' dependencies. This initial layout
uses one version and release unit, rather than three independently published
packages. Examples, fixtures and replay tooling stay in the repository; the
published package excludes executable tooling and examples. The checked source
contract fixture remains included for consumer validation.

The WebGPU entry points require `vtkPointSpriteMapper`, `vtkPointGaussianMapper` and compressed-texture support
from [the fork](https://github.com/PaulHax/vtk-js) at the exact revision in
[`vtkjs-fork.env`](./vtkjs-fork.env). Build it and make its ESM package and native
declarations available as `@kitware/vtk.js` in the consuming project:

```bash
source ./vtkjs-fork.env
# In a separate checkout of VTKJS_FORK_REPO at VTKJS_FORK_COMMIT:
npm ci && npm run build:esm
# In the consumer:
mkdir -p node_modules/@kitware
ln -s /absolute/path/to/vtk-js/dist/esm node_modules/@kitware/vtk.js
```

Use the pinned vtk.js fork for `/webgpu`, `/scene` and `/surface/webgpu`.
These modules rely on point and texture APIs absent from the npm release.

For a source checkout, install tooling with `npm ci --ignore-scripts` followed
by `npm rebuild` to run dependency install scripts. Link the built pinned VTK
package as above, then run `npm run prepare`. Declaration
emission uses its native types, so a Git install without that setup is not a
supported shortcut.

The old combined `/vtk`, `/copc-worker` and `/tiles3d-decode-worker` exports are
removed. Point symbols formerly at the package root now come from `/points`;
mesh configuration and decoder symbols now come from `/tiles3d`. See
[the module and worker contracts](./docs/modules.md) for migration and service
ownership.

## Usage

### Streaming scene

```ts
import { decodeAssets } from "tiled-vtkjs/assets";
import {
  copcPointCloud,
  createStreamingScene,
  globe,
  sceneFrameAt,
  terrainRgb,
  tileset3d,
  xyzImagery,
} from "tiled-vtkjs/scene";

const canvas = document.querySelector("canvas")!;
const frame = sceneFrameAt({ lon: 4.888, lat: 52.364, height: 43 });
const scene = createStreamingScene({ canvas, frame, assets: decodeAssets() });

scene.add(
  globe({
    terrain: terrainRgb({ url: "/terrain/{z}/{x}/{y}.png", maxZoom: 12 }),
    imagery: [xyzImagery({ url: "/imagery/{z}/{x}/{y}.jpg", maxZoom: 19 })],
  }),
);
scene.add(tileset3d({ url: "/buildings/tileset.json" }));
scene.add(
  copcPointCloud({
    url: "/survey.copc.laz",
    placement: { crs: "EPSG:28992" },
  }),
);
scene.navigation.flyTo({ lon: 4.888, lat: 52.364, height: 800 });
```

Add layers immediately to overlap tile loading with WebGPU startup.
Await `scene.ready()` when you need the device.

[`vectorBasemap({ style })`](docs/modules.md#add-a-vector-map) paints
MapLibre tiles on the globe and places labels over the view.

Source descriptors accept attribution text and a URL. Read the currently
drawn credits with `scene.attributions()` and update the credit element from
`scene.onAttributionsChanged()`. The globe retains CPU copies of elevation
geometry and decoded imagery for picking and resource recreation. These
copies and active GPU storage count against `memory.cacheBytes`. Imagery uses
Web Mercator, whose source grid ends at about 85 degrees of latitude.

When bundling the decoder assets to a separate directory, pass the served
directory as `decodeAssets({ base })`. Tilesets use ECEF by default and accept
an explicit `tilesetToScene` matrix. RD New placement uses the closest of the
Rotterdam, Delft and Amsterdam survey anchors. Supply a model matrix for
another projected site.

### Scene configuration

Set cache bytes and fixed primitive budgets when creating a scene. For example,
give the scene 512 MiB of cache and 4 million points with
`memory: { cacheBytes: 512 * 1024 ** 2 }, budgets: { points: 4_000_000 }`.
Defaults depend on the WebGPU adapter and display. The point budget is shared
across the scene's point clouds. Use a member's `ready` promise to access its
controls, `setVisible()` to hide or show it, and `release()` to remove it.
Call `scene.dispose()` to close the view.

### vtk.js examples

The runnable app in [examples/vtk](./examples/vtk/) requires WebGPU for
streamed content.

- **Dataset explorer** opens Luxembourg lidar and imagery over streamed
  terrain. Load hosted point clouds, building meshes, and Gaussian splats
  through **Add dataset**. **Reset view** frames the dataset.
- **Simple** demonstrates mounting one worker-backed COPC cloud.
- **Instrumented** adds point-size and budget controls, a frame chart, and
  local gesture and telemetry recording.
- **Mesh** streams 3DBAG buildings. **Combined** draws AHN4 lidar and 3DBAG
  in a common ENU frame.

See the [Gaussian content profile](./docs/gaussian-splats.md) and the
[city dataset notes](./examples/vtk/scene/GAUSSIAN_DATA.md).

### Supported 3D Tiles profile

The tileset source supports 3D Tiles 1.0 and 1.1 with the following content.

- `ADD` and `REPLACE` refinement, affine transforms, external tilesets, multiple contents, and byte-identified glTF or GLB content.
- Modern 28-byte `b3dm` with embedded GLB 2.0, including feature-table RTC and `CESIUM_RTC`. Composite `cmpt` tiles can nest supported geometry. The reader reports typed errors for 20-byte and 24-byte `b3dm` headers and GLB 1.0.
- `pnts` with float or quantized positions, supported RGB encodings, RTC, and Draco. The shared point renderer supports opaque points.
- explicit trees, including contentless structural ancestors. Traversal uses
  each authored tile's box, sphere, or region bounds and can cull each
  content against its authored bounds;
- implicit `QUADTREE` and `OCTREE` in any explicit tile, with box or
  region bounds and zero or more content URI templates. Octree templates
  include `{z}` alongside `{level}`, `{x}`, and `{y}`. Templates can use
  extensionless paths;
- up to 54 available levels, with up to 26 quadtree or 17 octree levels per
  subtree so coordinate and availability indices remain exact;
- JSON and binary version 1 subtrees with constant or bitstream
  availability, including buffers fetched from the subtree document's URI
  base through the same request policy. Separate availability streams
  control each content. Tileset metadata with a valid 12-component
  `TILE_BOUNDING_BOX` overrides the subdivision-derived box.
- glTF required extensions `KHR_draco_mesh_compression`, `KHR_texture_basisu`,
  `KHR_materials_unlit`, `KHR_mesh_quantization`, and `EXT_meshopt_compression`. Other required extensions
  fail as `TileUnsupportedExtensionError` with tile URI and decode stage.
- glTF `TRIANGLES` and `TRIANGLE_STRIP` primitive modes for meshes and supported `POINTS` content.
  See [Gaussian reconstruction profiles](./docs/gaussian-splats.md#decoded-content).

Implicit subtrees share the scene cache. Until an unknown subtree is loaded,
the selector retains drawable ancestors for visible replacement groups.

Implicit tiling requires box or region bounds. Tile metadata bounds
require an inline tileset schema. Malformed subtree bounds, buffers and
availability produce typed errors, as do an implicit content URI that
resolves to an external tileset or levels beyond the exact index range.

### Scene coordinates and picking

Meshes and volumes use the scene frame and each tileset's placement. Vertex
and point arrays remain relative to their tile origins. The WebGPU mappers
use a stabilized scene origin to preserve precision at large coordinates.

Call `member.pick(scene.navigation.camera(), x, y)` on a mounted mesh, splat,
or point dataset. The coordinates are CSS pixels within the canvas. A hit
includes a point on the cursor ray in scene coordinates and its ray depth.
Set `pickMetadata: true` on `tileset3d` to add `feature` with the feature ID and property object on mesh and point hits.
Meshes respect the alpha mask for CPU-readable textures. Point picking
uses the drawn point prefixes and chooses the nearest hit in the smallest
screen-space radius with a sample.

## Architecture

The request queue assigns work to network, decode and sort lanes. A failed
replacement keeps its drawable ancestor. Terrain geometry, rasters and
tile decoding use workers. The shared upload queue realizes GPU data with a
2 ms budget during motion and a 7 ms budget when settled. The exact time
can run over the budget by one upload.

Reported cache usage combines retained CPU payloads and GPU residency.
The cache evicts unused deep tiles first and retains content used in the
current frame even when it exceeds the configured limit. The layer
statistics report allocated GPU bytes, including reserved buffer capacity.

## Run the tools and tests

Running the TypeScript tools and tests requires Node 22.18 or newer.
For runtime requirements, see `engines`.

## License

[MIT](./LICENSE)
