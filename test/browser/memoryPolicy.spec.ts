import { afterAll, beforeAll, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import type { Page } from "playwright";
import {
  browserFor,
  closeBrowsers,
  collectPageFailures,
  EXAMPLE_DIST,
} from "./browserSession";
import { startStaticServer, type StaticServer } from "./server";

let directory: string;
let server: StaticServer;
const box = (x = 0) => ({ box: [x, 0, 0, 2, 0, 0, 0, 2, 0, 0, 0, 1] });
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "tile-memory-"));
  for (const [name, size, color, x] of [
    ["large", 32, "red", -2.5],
    ["tiny", 4, "lime", 2.5],
    ["replacement", 8, "red", 0],
  ] as const) {
    const root = join(directory, name);
    await mkdir(root);
    const vertices = new Float32Array([
      -1.5, -1.5, 0, 1.5, -1.5, 0, 1.5, 1.5, 0, -1.5, -1.5, 0, 1.5, 1.5, 0,
      -1.5, 1.5, 0,
    ]);
    const normals = new Float32Array(
      Array.from({ length: 18 }, (_, i) => (i % 3 === 2 ? 1 : 0)),
    );
    const uv = new Float32Array([0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1]);
    await writeFile(
      join(root, "geometry.bin"),
      Buffer.concat([
        Buffer.from(vertices.buffer),
        Buffer.from(normals.buffer),
        Buffer.from(uv.buffer),
      ]),
    );
    const gltf = {
      asset: { version: "2.0" },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0, translation: [x, 0, 0] }],
      meshes: [
        {
          primitives: [
            {
              attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 },
              material: 0,
            },
          ],
        },
      ],
      buffers: [{ uri: "geometry.bin", byteLength: 192 }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 72 },
        { buffer: 0, byteOffset: 72, byteLength: 72 },
        { buffer: 0, byteOffset: 144, byteLength: 48 },
      ],
      accessors: [
        {
          bufferView: 0,
          componentType: 5126,
          count: 6,
          type: "VEC3",
          min: [-1.5, -1.5, 0],
          max: [1.5, 1.5, 0],
        },
        { bufferView: 1, componentType: 5126, count: 6, type: "VEC3" },
        { bufferView: 2, componentType: 5126, count: 6, type: "VEC2" },
      ],
      materials: [
        {
          doubleSided: true,
          extensions: { KHR_materials_unlit: {} },
          pbrMetallicRoughness: {
            baseColorTexture: { index: 0 },
            metallicFactor: 0,
          },
        },
      ],
      extensionsUsed: ["KHR_materials_unlit"],
      textures: [{ source: 0 }],
      images: [{ uri: "image.png" }],
    };
    await writeFile(join(root, "model.gltf"), JSON.stringify(gltf));
    await writeFile(
      join(root, "image.png"),
      await sharp({
        create: { width: size, height: size, channels: 4, background: color },
      })
        .png()
        .toBuffer(),
    );
    const rootTile = {
      boundingVolume: box(x),
      geometricError: 0,
      content: { uri: "model.gltf" },
    };
    if (name === "replacement") {
      const fine = { ...gltf, images: [{ uri: "fine.png" }] };
      await writeFile(join(root, "fine.gltf"), JSON.stringify(fine));
      await writeFile(
        join(root, "fine.png"),
        await sharp({
          create: { width: 16, height: 16, channels: 4, background: "lime" },
        })
          .png()
          .toBuffer(),
      );
      Object.assign(rootTile, {
        geometricError: 100,
        refine: "REPLACE",
        children: [0, 1].map(() => ({
          boundingVolume: box(),
          geometricError: 0,
          content: { uri: "fine.gltf" },
        })),
      });
    }
    await writeFile(
      join(root, "tileset.json"),
      JSON.stringify({
        asset: { version: "1.1" },
        geometricError: rootTile.geometricError,
        root: { refine: "REPLACE", ...rootTile },
      }),
    );
  }
  server = await startStaticServer({
    "/memory-fixtures": directory,
    "/": EXAMPLE_DIST,
  });
});
afterAll(async () => {
  await closeBrowsers();
  await server?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

// The page exposes diagnostics and controls; assertions also verify pixels and picking.
const eventually = (read: () => unknown | Promise<unknown>) =>
  expect.poll(read);
const state = (page: Page): Promise<any> =>
  page.evaluate(() => (window as any).memoryMeasurement.snapshot());
const call = (page: Page, method: string, ...args: any[]) =>
  page.evaluate(
    ({ method, args }) => (window as any).memoryMeasurement[method](...args),
    { method, args },
  );
const open = async (query = "") => {
  const page = await (
    await browserFor("software")
  ).newPage({ viewport: { width: 800, height: 700 } });
  const failures = collectPageFailures(page);
  await page.goto(
    `${server.origin}/memory/index.html?budget=${6144 / 1048576}&cpu=65536&work=65536&${query}`,
  );
  await page.waitForFunction(() => !!(window as any).memoryMeasurement);
  return { page, failures };
};
const colors = async (page: Page, viewer = "#viewer") => {
  const { data, info } = await sharp(await page.locator(viewer).screenshot())
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const counts = { red: 0, green: 0, blue: 0, redX: 0, redY: 0 };
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, b] = [data[i]!, data[i + 1]!, data[i + 2]!];
    if (r > 80 && r > 2 * g && r > 2 * b) {
      counts.red++;
      counts.redX += (i / 4) % info.width;
      counts.redY += Math.floor(i / 4 / info.width);
    }
    if (g > 80 && g > 2 * r && g > 2 * b) counts.green++;
    if (b > 80 && b > 2 * r && b > 2 * g) counts.blue++;
  }
  return counts;
};
const waitDrawn = async (page: Page, count: number) => {
  await eventually(async () => {
    const s = await state(page);
    return s.settled && s.drawn;
  }).toBe(count);
};

it("keeps the displayed coverage after the cache budget drops below the two live meshes", async () => {
  const { page, failures } = await open("asset=large&asset=tiny");
  try {
    await waitDrawn(page, 2);
    await page.locator("#budget").fill("1024");
    await page.getByRole("button", { name: "Apply budget" }).click();
    await expect
      .poll(async () => {
        const painted = await colors(page);
        return painted.red > 50 && painted.green > 50;
      })
      .toBe(true);
    await page.getByRole("button", { name: "Remove last" }).click();
    await expect
      .poll(async () => {
        const painted = await colors(page);
        return painted.red > 50 && painted.green === 0;
      })
      .toBe(true);
    expect(failures).toEqual([]);
  } finally {
    await page.close();
  }
});

it("redraws retained content after WebGPU recreation and clears it on removal", async () => {
  const { page, failures } = await open("asset=large");
  try {
    await waitDrawn(page, 1);
    const before = (await state(page)).paints;
    await call(page, "resetDevice");
    await expect
      .poll(
        async () =>
          (await state(page)).paints > before && (await colors(page)).red > 50,
      )
      .toBe(true);
    await call(page, "remove", "asset-0");
    await expect.poll(async () => (await colors(page)).red).toBe(0);
    expect(failures).toEqual([]);
  } finally {
    await page.close();
  }
});
