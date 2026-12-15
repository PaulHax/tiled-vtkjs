import { readdir, readFile } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

const generatedRoot = resolve(process.argv[2] ?? "");
const checkedRoot = resolve(
  process.argv[3] ?? new URL("./tiles3d-implicit/", import.meta.url).pathname,
);

const gather = async (
  rootNode: string,
  folder = rootNode,
  observed = new Map<string, Buffer>(),
): Promise<Map<string, Buffer>> => {
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) {
      await gather(rootNode, path, observed);
    } else {
      observed.set(relative(rootNode, path), await readFile(path));
    }
  }
  return observed;
};

const generated = await gather(generatedRoot);
const checked = await gather(checkedRoot);
const paths = [...new Set([...generated.keys(), ...checked.keys()])].sort();
const deltas: string[] = [];

for (const path of paths) {
  const actual = generated.get(path);
  const expected = checked.get(path);
  if (actual === undefined || expected === undefined) {
    deltas.push(
      `${path}: ${actual === undefined ? "missing generated" : "missing checked"}`,
    );
  } else if (extname(path) === ".json") {
    if (
      !isDeepStrictEqual(
        JSON.parse(actual.toString("utf8")),
        JSON.parse(expected.toString("utf8")),
      )
    ) {
      deltas.push(`${path}: JSON differs`);
    }
  } else if (!actual.equals(expected)) {
    deltas.push(`${path}: bytes differ`);
  }
}

if (deltas.length > 0) {
  throw new Error(`checked terrane fixture is stale:\n${deltas.join("\n")}`);
}

console.log(`terrane fixture matches current producer (${paths.length} files)`);
