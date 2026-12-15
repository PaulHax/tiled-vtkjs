import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

type BundleChunk = {
  file: string;
  src?: string;
  isEntry?: boolean;
  imports?: string[];
  dynamicImports?: string[];
};
type PackageInfo = Record<string, BundleChunk>;
type DependencyPin = Record<string, string>;

const require = createRequire(import.meta.url);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const fail: (detail: string) => never = (detail) => {
  console.error(`verifyChain: FAIL: ${detail}`);
  process.exit(1);
};

const readPin = (): DependencyPin => {
  const text = readFileSync(join(root, "vtkjs-fork.env"), "utf8");
  const pin = Object.fromEntries(
    text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"))
      .map((line) => {
        const index = line.indexOf("=");
        return [line.slice(0, index).trim(), line.slice(index + 1).trim()];
      }),
  );
  if (!/^[0-9a-f]{40}$/.test(pin.VTKJS_FORK_COMMIT ?? "")) {
    fail(
      `VTKJS_FORK_COMMIT needs 40 hex digits. Got '${pin.VTKJS_FORK_COMMIT}'`,
    );
  }
  return pin;
};

const readGit = (cwd: string, ...args: string[]) => {
  try {
    return execFileSync("git", args, {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
  } catch {
    return null;
  }
};

const checkVtkJs = (pin: DependencyPin) => {
  const dir = process.env.VTK_JS_DIR
    ? resolve(process.env.VTK_JS_DIR)
    : dirname(require.resolve("@kitware/vtk.js/package.json"));
  const inputSource = statSync(dir, { throwIfNoEntry: false })
    ? dir
    : fail(`Missing vtk.js directory ${dir}`);
  const repoRoot =
    readGit(inputSource, "rev-parse", "--show-toplevel") ??
    fail(`${inputSource} must be inside a vtk.js checkout`);
  const head = readGit(repoRoot, "rev-parse", "HEAD");
  if (head !== pin.VTKJS_FORK_COMMIT) {
    fail(
      `vtk.js is at ${head}. Run npm run build:esm at ${pin.VTKJS_FORK_COMMIT}.`,
    );
  }
  const changed = readGit(
    repoRoot,
    "status",
    "--porcelain",
    "--untracked-files=no",
  );
  if (changed !== "") {
    fail(`Tracked files differ from the vtk.js pin in ${repoRoot}\n${changed}`);
  }
  // Renderer sources must predate the build.
  const built = statSync(join(inputSource, "package.json"), {
    throwIfNoEntry: false,
  });
  if (!built) fail(`${inputSource} lacks the vtk.js package manifest`);
  const sources = (readGit(repoRoot, "ls-files", "-z", "Sources") ?? "")
    .split("\0")
    .filter(Boolean);
  const staleSource = sources.find(
    (filePath) => statSync(join(repoRoot, filePath)).mtimeMs > built.mtimeMs,
  );
  if (sources.length === 0 || staleSource !== undefined) {
    fail(
      staleSource
        ? `${join(repoRoot, staleSource)} is newer than the build in ${inputSource}. Rebuild 'npm run build:esm'.`
        : `${repoRoot} tracks no Sources, so it is not a vtk.js checkout`,
    );
  }
  return head;
};

const rejectVtkVersionRanges = () => {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  for (const field of [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ]) {
    const spec = manifest[field]?.["@kitware/vtk.js"];
    if (spec) {
      fail(
        `vtkPointSpriteMapper needs the pinned fork. Remove @kitware/vtk.js ${spec} from ${field}.`,
      );
    }
  }
};

// Minification preserves registration names.
const registersClass = (text: string, className: string) =>
  new RegExp(`classHierarchy\\.push\\(\\s*["'\`]${className}["'\`]`).test(text);

const verifyExampleEntries = () => {
  const output = join(root, "examples", "vtk", "dist");
  const manifestPath = join(output, ".vite", "manifest.json");
  const indexFile: PackageInfo = statSync(manifestPath, {
    throwIfNoEntry: false,
  })
    ? JSON.parse(readFileSync(manifestPath, "utf8"))
    : {};
  const entries = Object.values(indexFile).filter((chunk) => chunk.isEntry);
  const explorerEntry = entries.find((chunk) => chunk.src === "index.html");
  const simpleEntry = entries.find(
    (chunk) => chunk.src === "simple/index.html",
  );
  const webgpuFixturesEntry = entries.find(
    (chunk) => chunk.src === "webgpu/fixtures.html",
  );
  if (!explorerEntry || !simpleEntry || !webgpuFixturesEntry) {
    return fail(
      `Rebuild ${manifestPath} with npm run example:build to include explorer, simple and WebGPU.`,
    );
  }

  const collectChunkFiles = (entry: BundleChunk, includeDynamic = false) => {
    const paths = new Set<string>();
    const visit = (chunk: BundleChunk) => {
      if (paths.has(chunk.file)) return;
      paths.add(chunk.file);
      for (const imported of chunk.imports ?? []) visit(indexFile[imported]!);
      if (includeDynamic)
        for (const imported of chunk.dynamicImports ?? [])
          visit(indexFile[imported]!);
    };
    visit(entry);
    return paths;
  };

  const readBundle = (files: Set<string>) =>
    Buffer.concat([...files].map((file) => readFileSync(join(output, file))));
  const requiredFeatures = (content: string) => ({
    vtkPointSpriteMapper: registersClass(content, "vtkPointSpriteMapper"),
    vtkWebGPUPointSpriteMapper: registersClass(
      content,
      "vtkWebGPUPointSpriteMapper",
    ),
    vtkWebGPURenderWindow: registersClass(content, "vtkWebGPURenderWindow"),
    worldSize:
      /["'`]pointSizeScale["'`]\s*,\s*["'`]circle["'`]\s*,\s*["'`]worldSize["'`]/.test(
        content,
      ),
    maximumPointCount: content.includes("maximumPointCount"),
  });
  const pageList = [
    ["explorer", explorerEntry],
    ["simple", simpleEntry],
  ] as const;
  const chunks = pageList.map(
    ([name, entry]) => [name, collectChunkFiles(entry)] as const,
  );
  const entryBundles = new Map(
    chunks.map(([name, files]) => [name, readBundle(files)]),
  );
  for (const [fieldName] of pageList) {
    const required = requiredFeatures(
      entryBundles.get(fieldName)!.toString("utf8"),
    );
    const missing = Object.entries(required)
      .filter(([, present]) => !present)
      .map(([feature]) => feature);
    if (missing.length) {
      fail(
        `${fieldName} lacks ${missing.join(", ")}. Check the vtk.js point-sprite mapper and Geometry profile import.`,
      );
    }
  }
  const webgpuBundle = readBundle(
    collectChunkFiles(webgpuFixturesEntry, true),
  ).toString("utf8");
  for (const className of [
    "vtkWebGPURenderWindow",
    "vtkWebGPUCamera",
    "vtkWebGPUCellArrayMapper",
    "vtkWebGPUPointSpriteMapper",
    "vtkWebGPUSourceOverTranslucentPass",
    "vtkWebGPUGaussianPageStorage",
  ]) {
    if (!registersClass(webgpuBundle, className)) {
      fail(`WebGPU fixture omits ${className}`);
    }
  }

  // The default viewer excludes profiling hooks.
  for (const [fieldName] of pageList) {
    if (
      entryBundles.get(fieldName)!.toString("utf8").includes("input-recorder")
    ) {
      fail(`Load the capture overlay dynamically in ${fieldName}`);
    }
  }
  const harnessFiles = new Set(
    Object.entries(indexFile)
      .filter(([id]) => id.startsWith("harness/"))
      .map(([, chunk]) => chunk.file),
  );
  if (!harnessFiles.size) fail(`Missing harness entry in ${manifestPath}`);
  for (const [name, files] of chunks) {
    for (const file of files) {
      if (harnessFiles.has(file)) fail(`${name} imports ${file} eagerly`);
    }
  }

  const file = join(output, explorerEntry.file);
  const byteView = entryBundles.get("explorer")!;
  return {
    file,
    sha256: createHash("sha256").update(byteView).digest("hex"),
    bytes: byteView.length,
    present: Object.keys(requiredFeatures(byteView.toString("utf8"))),
  };
};

const pin = readPin();
const commit = checkVtkJs(pin);
rejectVtkVersionRanges();
const bundle = verifyExampleEntries();

console.log(`  vtk.js         : ${commit} (${pin.VTKJS_FORK_BRANCH})`);
console.log(`  example bundle : ${bundle.file}`);
console.log(`  bundle sha256  : ${bundle.sha256} (${bundle.bytes} bytes)`);
console.log(`  bundle carries : ${bundle.present.join(", ")}`);
console.log("CHAIN VERIFY PASS: example built from the pinned vtk.js commit");
