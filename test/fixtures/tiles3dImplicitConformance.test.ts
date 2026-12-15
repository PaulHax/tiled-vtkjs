import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { Validators } from "3d-tiles-validator";
import gltfValidator from "gltf-validator";
import { afterAll, describe, expect, it } from "vitest";

import {
  childSubtreePath,
  generalImplicitDocument,
  octreeRootPath,
  quadtreeRootPath,
  tileContentPaths,
  writeGeneralImplicitFixture,
  type ImplicitTiling,
} from "./generalImplicit";

const execute = promisify(execFile);
const fixtureRoot = fileURLToPath(
  new URL("./tiles3d-implicit/", import.meta.url),
);
const temporaryRoot = await mkdtemp(
  resolve(tmpdir(), `tiled-vtkjs-implicit-${process.pid}-`),
);

afterAll(async () => {
  await rm(temporaryRoot, { recursive: true, force: true });
});

const findFilesByExtension = async (
  rootNode: string,
  extensionData: string,
  relative = "",
): Promise<string[]> => {
  const paths: string[] = [];
  for (const entry of await readdir(resolve(rootNode, relative), {
    withFileTypes: true,
  })) {
    const path = join(relative, entry.name);
    if (entry.isDirectory()) {
      paths.push(
        ...(await findFilesByExtension(rootNode, extensionData, path)),
      );
    } else if (extname(entry.name) === extensionData) {
      paths.push(resolve(rootNode, path));
    }
  }
  return paths.sort();
};

const validateTileset = async (
  tilesetFile: string,
  caption: string,
  validateContentData = false,
) => {
  const optionsFile = resolve(temporaryRoot, `${caption}-options.json`);
  const reportFile = resolve(temporaryRoot, `${caption}-report.json`);
  await writeFile(optionsFile, JSON.stringify({ validateContentData }), "utf8");
  const validator = fileURLToPath(
    new URL("../../node_modules/.bin/3d-tiles-validator", import.meta.url),
  );
  await execute(
    validator,
    [
      "--tilesetFile",
      tilesetFile,
      "--optionsFile",
      optionsFile,
      "--reportFile",
      reportFile,
    ],
    { cwd: dirname(tilesetFile) },
  );
  const report = JSON.parse(await readFile(reportFile, "utf8"));
  expect(report, JSON.stringify(report.issues ?? [], null, 2)).toMatchObject({
    numErrors: 0,
    numWarnings: 0,
    numInfos: 0,
  });
  expect(report.issues ?? []).toEqual([]);
};

describe("implicit terrain tiles", () => {
  it("validates explicit and implicit trees separately", async () => {
    await validateTileset(resolve(fixtureRoot, "tileset.json"), "implicit");
    await validateTileset(
      resolve(fixtureRoot, "explicit/tileset.json"),
      "explicit",
    );
  }, 120_000);

  it("checks glTF conformance for each terrain payload", async () => {
    const contents = await findFilesByExtension(fixtureRoot, ".glb");
    expect(contents.length).toBeGreaterThan(4);
    for (const content of contents) {
      const report = await gltfValidator.validateBytes(
        new Uint8Array(await readFile(content)),
        { uri: content, writeTimestamp: false },
      );
      expect(
        report.issues.numErrors,
        `${content}: ${JSON.stringify(report.issues.messages, null, 2)}`,
      ).toBe(0);
      expect(report.issues.numWarnings).toBe(0);
    }
  });
});

describe("implicit hierarchy validation", () => {
  it("validates both streams in nested octrees with extensionless GLBs", async () => {
    const directory = resolve(temporaryRoot, "general");
    await writeGeneralImplicitFixture(directory);
    const [left, right] = generalImplicitDocument().root.children;
    const branches: [string, ImplicitTiling][] = [
      [octreeRootPath, left.implicitTiling],
      [childSubtreePath, left.implicitTiling],
      [quadtreeRootPath, right.implicitTiling],
    ];
    for (const [fixturePath, implicit] of branches) {
      const result = await Validators.validateSubtreeFile(
        resolve(directory, fixturePath),
        { wasPresent: false, validatedElement: undefined },
        implicit,
      );
      expect(result.issues, JSON.stringify(result.issues, null, 2)).toEqual([]);
    }
    // The walker follows content.uri only, so check each stream.
    for (const index of [0, 1]) {
      const stream = resolve(temporaryRoot, "stream-" + index);
      await writeGeneralImplicitFixture(stream, index);
      await validateTileset(
        resolve(stream, "tileset.json"),
        "stream-" + index,
        true,
      );
    }
    for (const content of tileContentPaths) {
      const report = await gltfValidator.validateBytes(
        new Uint8Array(await readFile(resolve(directory, content))),
        { uri: content, writeTimestamp: false },
      );
      expect(
        report.issues,
        JSON.stringify(report.issues.messages),
      ).toMatchObject({
        numErrors: 0,
        numWarnings: 0,
      });
    }
  }, 120_000);
});
