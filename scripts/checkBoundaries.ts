import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootNode = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const allowedImports: Record<string, readonly string[]> = {
  core: [],
  points: ["core"],
  tiles3d: ["core"],
  webgpu: ["core"],
  surface: ["core"],
  vector: ["core", "surface"],
  assets: ["tiles3d"],
  scene: ["assets", "core", "points", "surface", "tiles3d", "vector", "webgpu"],
};
const modules = Object.keys(allowedImports);
const findSourceFiles = async (directory: string) =>
  (await readdir(directory, { recursive: true, withFileTypes: true }))
    .filter((entry) => !entry.isDirectory() && entry.name.endsWith(".ts"))
    .map((entry) => resolve(entry.parentPath, entry.name));

const VTK_JS = "@kitware/vtk.js";
const isVtk = (moduleId: string) => moduleId.startsWith(VTK_JS);
const resolveTsImport = (from: string, specifier: string) => {
  const destination = resolve(dirname(from), specifier);
  return [
    destination,
    `${destination}.ts`,
    resolve(destination, "index.ts"),
  ].find((option) => option.endsWith(".ts") && existsSync(option));
};
// Follow literal import() calls and type dependencies too.
const readImports = (source: string) =>
  [
    ...source.matchAll(
      /\b(?:import|export)\s+(?:[^;"']*?\s+from\s+)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']|\bnew\s+URL\(\s*["'](\.[^"']+\.ts)["']\s*,\s*import\.meta\.url/g,
    ),
  ].map((matched) => (matched[1] ?? matched[2] ?? matched[3])!);

type InputFile = { path: string; module: string; specifiers: string[] };
const files: InputFile[] = [];

for (const loadedModule of modules) {
  const paths = await findSourceFiles(resolve(rootNode, "src", loadedModule));
  if (loadedModule === "core") paths.push(resolve(rootNode, "src/index.ts"));
  for (const filePath of paths) {
    const content = await readFile(filePath, "utf8");
    const dash = content
      .split("\n")
      .findIndex((pathLine) => pathLine.includes("\u2014"));
    assert(
      dash < 0,
      `${relative(rootNode, filePath)}:${dash + 1} contains an em dash`,
    );
    if (filePath.endsWith(".test.ts")) continue;
    const inputSource = content.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
    const specifiers = readImports(inputSource);
    files.push({ path: filePath, module: loadedModule, specifiers });
    const validate = (moduleId: string) => {
      const location = relative(rootNode, filePath);
      if (moduleId.startsWith(".")) {
        const destination = relative(
          resolve(rootNode, "src"),
          resolve(dirname(filePath), moduleId),
        );
        const owner = destination.split("/")[0];
        assert(
          owner === loadedModule ||
            allowedImports[loadedModule]!.includes(owner!) ||
            (owner === "webgpu" &&
              location.startsWith("src/" + loadedModule + "/webgpu/")),
          `${location} cannot import ${moduleId}`,
        );
      } else {
        assert(loadedModule !== "core", `${location} imports ${moduleId}`);
        if (isVtk(moduleId)) {
          assert(
            loadedModule === "webgpu" ||
              /\/src\/(?:points|surface|tiles3d|vector)\/webgpu\//.test(
                filePath,
              ),
            `${location} must import VTK through the adapter`,
          );
        }
      }
    };
    for (const moduleId of specifiers) validate(moduleId);
  }
}

const allowsVtk = (module: string): boolean =>
  module === "webgpu" || allowedImports[module]!.some(allowsVtk);
const graph = new Map(files.map((inputFile) => [inputFile.path, inputFile]));
// The first path found is the shortest.
const findVtkDependencyPath = (start: string): string[] | undefined => {
  const ancestors = new Map<string, string | null>([[start, null]]);
  const pending = [start];
  const chainTo = (filePath: string | null): string[] =>
    filePath === null
      ? []
      : [...chainTo(ancestors.get(filePath)!), relative(rootNode, filePath)];
  for (const filePath of pending) {
    const inputFile = graph.get(filePath);
    if (inputFile === undefined) continue;
    for (const specifier of inputFile.specifiers) {
      if (isVtk(specifier)) return [...chainTo(filePath), specifier];
      if (!specifier.startsWith(".")) continue;
      const target = resolveTsImport(filePath, specifier);
      assert(
        target,
        `${relative(rootNode, filePath)} imports missing ${specifier}`,
      );
      if (ancestors.has(target)) continue;
      ancestors.set(target, filePath);
      pending.push(target);
    }
  }
  return undefined;
};
for (const inputFile of files) {
  if (
    allowsVtk(inputFile.module) ||
    /\/webgpu\//.test(relative(rootNode, inputFile.path))
  )
    continue;
  const chain = findVtkDependencyPath(inputFile.path);
  assert(
    chain === undefined,
    `Unexpected VTK dependency in ${relative(rootNode, inputFile.path)} via ${chain?.join(" -> ")}`,
  );
}
console.log("Package source boundaries verified");
