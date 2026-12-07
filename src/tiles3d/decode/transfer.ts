import type { DecodedPrimitive, DecodedTileContent } from "./types";

export type ContentBuffers = {
  readonly geometry: ReadonlySet<ArrayBuffer>;
  readonly textures: ReadonlySet<ArrayBuffer>;
};

/**
 * The distinct backing buffers a decoded tile owns, split into the two budget
 * buckets. One walk serves both byte accounting and the worker transfer list.
 */
export const collectContentBuffers = (
  primitives: readonly DecodedPrimitive[],
): ContentBuffers => {
  const geometry = new Set<ArrayBuffer>();
  const textures = new Set<ArrayBuffer>();
  for (const primitive of primitives) {
    if (primitive.kind === "gaussian") {
      for (const array of [
        primitive.positions,
        primitive.rotations,
        primitive.scales,
        primitive.opacities,
        primitive.sphericalHarmonics,
        primitive.quantizedHarmonics,
        primitive.modelToScene,
      ]) {
        if (array?.buffer instanceof ArrayBuffer) geometry.add(array.buffer);
      }
      continue;
    }
    for (const array of [
      primitive.positions,
      primitive.normals,
      primitive.colors,
      primitive.uvs,
      primitive.indices,
    ]) {
      if (array?.buffer instanceof ArrayBuffer) geometry.add(array.buffer);
    }
    const texture = primitive.material.baseColorTexture;
    if (texture?.kind === "rgba") {
      if (texture.rgba.buffer instanceof ArrayBuffer) {
        textures.add(texture.rgba.buffer);
      }
    } else if (texture?.kind === "compressed") {
      for (const level of texture.levels) {
        if (level.data.buffer instanceof ArrayBuffer) {
          textures.add(level.data.buffer);
        }
      }
    }
  }
  return { geometry, textures };
};

export const buildTransferList = (
  content: DecodedTileContent,
): ArrayBuffer[] => {
  const { geometry, textures } = collectContentBuffers(content.primitives);
  // A buffer shared by both buckets must still be transferred exactly once.
  return [
    ...new Set([
      ...geometry,
      ...textures,
      ...(content.meshPages?.pick.primitives.flatMap(({ alphaMask }) =>
        [
          alphaMask?.vertexColors?.buffer,
          alphaMask?.kind === "known"
            ? alphaMask.texture?.alpha.buffer
            : undefined,
        ].filter(
          (buffer): buffer is ArrayBuffer => buffer instanceof ArrayBuffer,
        ),
      ) ?? []),
      ...(content.meshPages?.primitives.flatMap(
        ({ vertices, indices, material }) => {
          const texture = material.baseColorTexture;
          const pixels =
            texture?.kind === "rgba" ? texture.rgba.buffer : undefined;
          return pixels instanceof ArrayBuffer
            ? [vertices.buffer, indices.buffer, pixels]
            : [vertices.buffer, indices.buffer];
        },
      ) ?? []),
      ...(content.splatPages?.pages.map(({ tuples }) => tuples.buffer) ?? []),
      ...(content.splatColors?.map(({ colors }) => colors.buffer) ?? []),
      ...(content.tileset?.placed ? [content.tileset.placed.buffer] : []),
      ...(content.subtree
        ? [
            content.subtree.tileAvailability,
            content.subtree.contentAvailability,
            content.subtree.childSubtreeAvailability,
          ].flatMap(({ bits }) =>
            typeof bits === "boolean" ? [] : [bits.buffer],
          )
        : []),
    ]),
  ];
};
