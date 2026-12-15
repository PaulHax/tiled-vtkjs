import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";

it("validates Terrane with strict producer rules", async () => {
  const body = await readFile(
    new URL("./tiles3d-implicit/tileset.json", import.meta.url),
    "utf8",
  );
  const manifest = JSON.parse(body);
  expect(manifest.asset.version).toBe("1.1");
  expect(manifest.root.refine).toBe("REPLACE");
  expect(manifest.root.children).toBeUndefined();
  expect(manifest.root.contents).toBeUndefined();
  expect(manifest.root.content).toEqual({
    uri: "content/{level}/{x}/{y}.glb",
  });
  expect(manifest.root.implicitTiling).toMatchObject({
    subdivisionScheme: "QUADTREE",
    subtreeLevels: 4,
    subtrees: { uri: "subtrees/{level}/{x}/{y}.subtree" },
  });
});
