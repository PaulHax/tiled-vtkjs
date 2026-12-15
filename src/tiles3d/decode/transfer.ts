import type { DecodedPrimitive, DecodedTileContent } from "./types";
import { featureBuffers } from "../featureMetadata";

type TileBuffers = {
  readonly geometry: ReadonlySet<ArrayBuffer>;
  readonly textures: ReadonlySet<ArrayBuffer>;
};

/**
 * The distinct backing buffers a decoded tile owns, split into the two budget
 * buckets. One walk serves both byte accounting and the worker transfer list.
 */
export const collectContentBuffers = (
  primitives: readonly DecodedPrimitive[],
): TileBuffers => {
  const geometry = new Set<ArrayBuffer>();
  const textures = new Set<ArrayBuffer>();
  for (const primitive of primitives) {
    if (primitive.kind === "points") {
      for (const buffer of featureBuffers(primitive.features))
        geometry.add(buffer);
      for (const array of [
        primitive.positions,
        primitive.rgb,
        primitive.sourcePointIndices,
      ]) {
        if (array?.buffer instanceof ArrayBuffer) geometry.add(array.buffer);
      }
      continue;
    }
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
    for (const buffer of featureBuffers(primitive.features))
      geometry.add(buffer);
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
  content: Pick<
    DecodedTileContent,
    | "primitives"
    | "meshPages"
    | "splatPages"
    | "splatColors"
    | "tileset"
    | "subtree"
  >,
): ArrayBuffer[] => {
  const { geometry, textures } = collectContentBuffers(content.primitives);
  // A buffer shared by both buckets must still be transferred exactly once.
  return [
    ...new Set([
      ...geometry,
      ...textures,
      ...(content.meshPages?.pick.primitives.flatMap(
        ({ positions, indices, uvs, alphaMask, features }) =>
          [
            ...featureBuffers(features),
            positions.buffer,
            indices?.buffer,
            uvs?.buffer,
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
            texture?.kind === "rgba"
              ? [texture.rgba.buffer]
              : (texture?.levels.map(({ data }) => data.buffer) ?? []);
          return [
            vertices.buffer,
            indices.buffer,
            ...pixels.filter(
              (buffer): buffer is ArrayBuffer => buffer instanceof ArrayBuffer,
            ),
          ];
        },
      ) ?? []),
      ...(content.splatPages?.pages.flatMap(
        ({ tuples: pointTuples, harmonics }) =>
          harmonics
            ? [pointTuples.buffer, harmonics.coefficients.buffer]
            : [pointTuples.buffer],
      ) ?? []),
      ...(content.splatColors?.map(({ colors }) => colors.buffer) ?? []),
      ...(content.tileset ? [content.tileset.nodes.buffer] : []),
      ...(content.subtree
        ? [
            ...[
              content.subtree.tileAvailability,
              ...content.subtree.contentAvailability,
              content.subtree.childSubtreeAvailability,
            ].flatMap(({ bits }) =>
              typeof bits === "boolean" ? [] : [bits.buffer],
            ),
            ...(content.subtree.metadataBounds
              ? [
                  content.subtree.metadataBounds.rows.buffer,
                  ...(content.subtree.metadataBounds.indexes
                    ? [content.subtree.metadataBounds.indexes.buffer]
                    : []),
                ]
              : []),
          ]
        : []),
    ]),
  ];
};
