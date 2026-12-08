import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Validators } from "3d-tiles-validator";
import { expect, it } from "vitest";

import {
  additive,
  broadReplacement,
  broadReplacementFixtures,
  external,
  groupedReplacement,
  groupedReplacementFixtures,
  multiple,
  tilesetJsonFixtures,
} from "./tilesetJson";
import {
  dracoBatchMetadata,
  dracoBatchMetadataFixtures,
} from "./tilesetMetadata";

type Reference = { uri?: string; url?: string };
type Tile = {
  content?: Reference;
  contents?: Reference[];
  children?: Tile[];
};

function validateReference(reference: Reference) {
  // The local-file resolver keeps query strings as filename characters.
  // The current schema also expects the 1.1 spelling of content.uri.
  reference.uri = (reference.uri ?? reference.url)!.split("?")[0];
  delete reference.url;
}

function standardizeTransport(tile: Tile) {
  if (tile.content) validateReference(tile.content);
  tile.contents?.forEach(validateReference);
  tile.children?.forEach(standardizeTransport);
}

it("validates the generated geometries and tileset hierarchies with Cesium", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tileset-json-conformance-"));
  try {
    const fixtures = [
      ...tilesetJsonFixtures(),
      ...broadReplacementFixtures(),
      ...groupedReplacementFixtures(),
      ...(await dracoBatchMetadataFixtures()),
    ];
    for (const [path, fixture] of fixtures) {
      const file = join(directory, new URL(path, "http://localhost").pathname);
      await mkdir(dirname(file), { recursive: true });
      if (fixture.kind === "binary") {
        await writeFile(file, fixture.body);
      } else {
        const document: { root?: Tile } = JSON.parse(String(fixture.body));
        if (document.root) standardizeTransport(document.root);
        await writeFile(file, JSON.stringify(document));
      }
    }
    for (const { url } of [
      multiple,
      additive,
      external,
      broadReplacement,
      groupedReplacement,
      dracoBatchMetadata,
    ]) {
      const result = await Validators.validateTilesetFile(join(directory, url));
      expect(result, JSON.stringify(result.issues, null, 2)).toMatchObject({
        numErrors: 0,
        numWarnings: 0,
      });
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
