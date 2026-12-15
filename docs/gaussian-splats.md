# Gaussian 3D Tiles

**Status: experimental.** Gaussian loading and rendering are not production-ready.

Mount a Gaussian tileset with `scene.add(tileset3d({ url }))`. A scene combines
the visible Gaussian ranges in one WebGPU page storage and depth sorter.
The [dataset explorer](../examples/vtk/) streams an existing city
reconstruction. Its [data record](../examples/vtk/scene/GAUSSIAN_DATA.md)
documents the source, placement, license record and hosting.

## Decoded content

`DecodedPrimitive.kind` distinguishes `mesh` and `gaussian`. Gaussian data retains
primitive-local Float32 centers, XYZW rotations, linear standard deviations,
linear opacity, and all supplied degree 0 through 3 spherical harmonics. RGB
coefficients remain floating point without color clamping. `modelToScene` is the
composed Float64 node, glTF axis, tile and scene transform; Gaussian consumers
must not add the mesh `content.origin` to it.

The uncompressed decoder accepts the `ellipse` kernel, `perspective` projection,
`cameraDistance` sorting and both Rec.709 display color spaces. The streamed renderer accepts `srgb_rec709_display` and passes this capability
to the decoder for validation before opening glTF dependencies. Unsupported required extensions and appearance
properties produce named errors across the decode worker boundary.

The uncompressed accessor profile is non-indexed POINTS with non-sparse
attributes. Skinning and morph targets are rejected. The selected city's draft
`KHR_gaussian_splatting_compression_spz_2` profile is also supported through
`@adobe/spz`, including SPZ version 3 and the producer's optional
`EXT_splat_opacity` power kernel. The codec contains its WASM and requires no
external codec URL. The draft SPZ format differs from the ratified
uncompressed attributes. Preserve the encoded axes. The glTF and tile
transforms orient centers, rotations and harmonics in the scene.
Small splats may look thin because the renderer skips the training
filter even for SPZ data marked `antialiased`.

The existing document-wide codec checks still require codec URLs
when Draco or Basis extensions are declared, including declarations associated
with an ignored Gaussian fallback material.

The worker refreshes color at rest. Set `splatHarmonicDegree` on
`tileset3d` for GPU shading on every frame.

Each splat costs 64 bytes in the scene cache and another 64 on the GPU.
Harmonic degrees 1, 2 and 3 add 12, 24 and 48 bytes per copy. The decoder
transfers each buffer of signed coefficients once. Degree zero needs
no extra buffer.

## Draw order and replacement

The WebGPU mapper sorts visible ranges by distance from the camera. The
scene keeps the GPU workspace available across publications, grows the
page storage when needed, and uploads new pages through the frame upload
queue. A fallback tile stays drawable until its replacement group has
resident pages. Intermediate and offscreen allocations follow the shared
tile cache.

## Running the city example

Build and link the exact renderer in `vtkjs-fork.env`, then run:

```sh
npm run build
npm run example -- --host 127.0.0.1 --port 5194
```

Open `/` and choose **Add dataset → 3D Tiles → Jastrzębia Góra**. The
city is a normal dataset in the main explorer, with the shared camera,
visibility, screen-space error control, source switcher and diagnostics.
A `?tiles=<tileset URL>` link opens a tileset directly, including on the root page.
The city preset uses the example server's fixed same-origin proxy because its
upstream redirect does not support browser CORS. Other URLs need a CORS-enabled
endpoint. The preset derives its local ENU frame from the supplied ECEF root
transform.

The tiny test GLB is synthetic and unlocated. It verifies standard attribute and
worker handling, not independent geographic alignment or producer compatibility.
