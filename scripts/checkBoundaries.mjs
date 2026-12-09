import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dependencies = {
  core: [],
  points: ["core"],
  tiles3d: ["core"],
  webgpu: ["core"],
  surface: ["core"],
  assets: ["tiles3d"],
  scene: ["assets", "core", "points", "surface", "tiles3d", "webgpu"],
};
const modules = Object.keys(dependencies);
const sourceFiles = async (directory) =>
  (
    await Promise.all(
      (
        await readdir(directory, { withFileTypes: true })
      ).map((entry) => {
        const path = resolve(directory, entry.name);
        return entry.isDirectory()
          ? sourceFiles(path)
          : path.endsWith(".ts")
            ? [path]
            : [];
      }),
    )
  ).flat();

for (const module of modules) {
  const paths = await sourceFiles(resolve(root, "src", module));
  if (module === "core") paths.push(resolve(root, "src/index.ts"));
  for (const path of paths) {
    const text = await readFile(path, "utf8");
    const dash = text.split("\n").findIndex((line) => line.includes("\u2014"));
    assert(dash < 0, `${relative(root, path)}:${dash + 1} contains an em dash`);
    if (path.endsWith(".test.ts")) continue;
    const source = text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
    const check = (specifier) => {
      const location = relative(root, path);
      if (specifier.startsWith(".")) {
        const target = relative(
          resolve(root, "src"),
          resolve(dirname(path), specifier),
        );
        const owner = target.split("/")[0];
        assert(
          owner === module ||
            dependencies[module].includes(owner) ||
            (owner === "webgpu" &&
              location.startsWith("src/" + module + "/webgpu/")),
          `${location} crosses its module boundary: ${specifier}`,
        );
      } else {
        assert(module !== "core", `${location} imports ${specifier}`);
        if (specifier.startsWith("@kitware/vtk.js")) {
          // The WebGPU backend is VTK-specific throughout.
          assert(
            module === "webgpu" ||
              /\/src\/(?:points|surface|tiles3d)\/webgpu\//.test(path),
            `${location} imports VTK outside its adapter`,
          );
        }
      }
    };
    // Match static imports/re-exports and literal dynamic/type imports,
    // including type-only references that disappear from the built graph.
    const imports = source.matchAll(
      /\b(?:import|export)\s+(?:[^;"']*?\s+from\s+)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']/g,
    );
    for (const match of imports) check(match[1] ?? match[2]);
  }
}
console.log("Package source boundaries verified");
