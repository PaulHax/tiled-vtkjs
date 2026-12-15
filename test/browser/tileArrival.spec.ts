import { mkdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { gaussianGlb } from "../fixtures/gaussianGlb";
import { gaussianTilesFixture } from "../fixtures/gaussianTiles";
import { markerGlb } from "../fixtures/tilesetJson";
import { browserFor, closeBrowsers } from "./browserSession";
import { buildFixturePage } from "./fixturePage";
import { startStaticServer, type StaticServer } from "./server";

type PixelCounts = { red: number; green: number; blue: number };
type DrawnFrame = {
  counts: PixelCounts;
  data: number[];
  tiles: string[];
  uploadJobs: number;
};
type ArrivalWindow = {
  arrival: {
    runUntilRequested(filePath: string): Promise<void>;
    requested(filePath: string): boolean;
    settle(): Promise<{ frames: number; uploadJobs: number }>;
    decoded(filePath: string): Promise<void>;
    frames(count: number): Promise<DrawnFrame[]>;
    pixels(): Promise<{ counts: PixelCounts; data: number[] }>;
  };
};

const rect = [0, 0, 0, 2, 0, 0, 0, 2, 0, 0, 0, 1];
const children = ["left", "right"].map((fieldName) => ({
  boundingVolume: { box: rect },
  geometricError: 0,
  content: { uri: fieldName + ".glb" },
}));
const tileTrees = {
  independent: { boundingVolume: { box: rect }, geometricError: 0.3, children },
  refine: {
    boundingVolume: { box: rect },
    geometricError: 0.3,
    refine: "REPLACE",
    content: { uri: "root.glb" },
    children,
  },
};
const tileContents = {
  splat: () => gaussianTilesFixture().files,
  mesh: () => ({
    "root.glb": markerGlb([0, 0, 0], [1, 0, 0], "Y", 4),
    "left.glb": markerGlb([-0.7, 0, 0], [0, 0, 1], "Y", 2),
    "right.glb": markerGlb([0.7, 0, 0], [0, 1, 0], "Y", 2),
  }),
};
type Kind = keyof typeof tileContents;

// Neutral gray isolates brightness changes.
const nestedTileset = {
  boundingVolume: { box: rect },
  geometricError: 0.3,
  refine: "REPLACE",
  content: { uri: "root.glb" },
  children: [
    {
      boundingVolume: { box: rect },
      geometricError: 0,
      content: { uri: "left.glb" },
    },
    {
      boundingVolume: { box: rect },
      geometricError: 0.1,
      content: { uri: "right.glb" },
      children: [
        {
          boundingVolume: { box: rect },
          geometricError: 0,
          content: { uri: "fine.glb" },
        },
      ],
    },
  ],
};
const grayPixel = [0.8, 0.8, 0.8] as const;
const cellGrid = Array.from({ length: 64 }, (_, i) => [
  -0.875 + 0.25 * (i % 8),
  -0.875 + 0.25 * Math.floor(i / 8),
]);
/** The glTF +Z axis runs south. */
const greySplats = (halfSize: (tileX: number) => boolean) => {
  const points = cellGrid.filter(([tileX]) => halfSize(tileX!));
  return new Uint8Array(
    gaussianGlb({
      count: points.length,
      mutate(_json, components) {
        components
          .get("POSITION")!
          .set(points.flatMap(([tileX, tileY]) => [tileX!, 0, tileY!]));
        components.get("KHR_gaussian_splatting:SCALE")!.fill(0.15);
        components.get("KHR_gaussian_splatting:OPACITY")!.fill(0.7);
        components
          .get("KHR_gaussian_splatting:SH_DEGREE_0_COEF_0")!
          .fill((grayPixel[0] - 0.5) / 0.2820947917738781);
      },
    }),
  );
};
const nestedContents = {
  splat: () => ({
    "root.glb": greySplats(() => true),
    "left.glb": greySplats((tileX) => tileX < 0),
    "right.glb": greySplats((tileX) => tileX > 0),
    "fine.glb": greySplats((tileX) => tileX > 0),
  }),
  mesh: () => {
    const triangleMesh = markerGlb([0, 0, 0], grayPixel, "Y", 4);
    return {
      "root.glb": triangleMesh,
      "left.glb": triangleMesh,
      "right.glb": triangleMesh,
      "fine.glb": triangleMesh,
    };
  },
} satisfies Record<Kind, () => Record<string, Uint8Array>>;

let chromiumInstance: Browser;
let httpServer: StaticServer;
let directory = "";
const requestGates = new Map<
  string,
  { started: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> }
>();
const gate = (filePath: string) => {
  let sample = requestGates.get(filePath);
  if (!sample) {
    sample = {
      started: Promise.withResolvers(),
      release: Promise.withResolvers(),
    };
    requestGates.set(filePath, sample);
  }
  return sample;
};

beforeAll(async () => {
  directory = await buildFixturePage({
    name: "tile-arrival",
    entry: "test/browser/tileArrivalPage.ts",
    html: {
      "index.html":
        '<!doctype html><style>body{margin:0}#view{width:96px;height:96px}</style><div id="view"></div><output></output><script type="module" src="./fixture.js"></script>',
    },
  });
  for (const category of Object.keys(tileContents) as Kind[]) {
    for (const [shape, root] of Object.entries({
      ...tileTrees,
      deep: nestedTileset,
    })) {
      const folder = resolve(directory, `${category}-${shape}`);
      await mkdir(folder, { recursive: true });
      await writeFile(
        resolve(folder, "tileset.json"),
        JSON.stringify({
          asset: { version: "1.1" },
          geometricError: 0.3,
          root: { refine: "REPLACE", ...root },
        }),
      );
      const build = shape === "deep" ? nestedContents : tileContents;
      for (const [name, bytes] of Object.entries(build[category]()))
        await writeFile(resolve(folder, name), bytes);
    }
  }
  httpServer = await startStaticServer(
    { "/dist": resolve("dist"), "/fixture": directory },
    {},
    undefined,
    undefined,
    undefined,
    (filePath) => {
      if (!filePath.endsWith(".glb")) return;
      const { started, release } = gate(filePath);
      started.resolve();
      return release.promise;
    },
  );
  chromiumInstance = await browserFor("software");
});

afterAll(async () => {
  await closeBrowsers();
  await httpServer?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

const openView = async (folder: string) => {
  const tab = await chromiumInstance.newPage();
  const reportedErrors: string[] = [];
  tab.on("pageerror", (error) => reportedErrors.push(error.message));
  const url = new URL("/fixture/index.html", httpServer.origin);
  url.searchParams.set("tileset", folder + "/tileset.json");
  await tab.goto(url.href);
  await tab
    .locator("output[data-ready=true]")
    .waitFor({ state: "attached" })
    .catch((cause) => {
      throw new Error(reportedErrors.join("\n"), { cause });
    });
  return tab;
};

const arrival = (tab: Page) => ({
  runUntilRequested: (filePath: string) =>
    tab.evaluate(
      (inputValue) =>
        (window as unknown as ArrivalWindow).arrival.runUntilRequested(
          inputValue,
        ),
      filePath,
    ),
  requested: (filePath: string) =>
    tab.evaluate(
      (inputValue) =>
        (window as unknown as ArrivalWindow).arrival.requested(inputValue),
      filePath,
    ),
  settle: () =>
    tab.evaluate(() => (window as unknown as ArrivalWindow).arrival.settle()),
  decoded: (filePath: string) =>
    tab.evaluate(
      (inputValue) =>
        (window as unknown as ArrivalWindow).arrival.decoded(inputValue),
      filePath,
    ),
  frames: (count: number) =>
    tab.evaluate(
      (inputValue) =>
        (window as unknown as ArrivalWindow).arrival.frames(inputValue),
      count,
    ),
  pixels: () =>
    tab.evaluate(() => (window as unknown as ArrivalWindow).arrival.pixels()),
});

const arrive = async (tab: Page, filePath: string) => {
  await gate(filePath).started.promise;
  gate(filePath).release.resolve();
  await arrival(tab).decoded(filePath);
};

const imagesDiffer = (a: readonly number[], b: readonly number[]) =>
  a.some((value, itemIndex) => Math.abs(value - b[itemIndex]!) > 8);

const luminanceAt = (testData: readonly number[], i: number) =>
  0.2126 * testData[i]! + 0.7152 * testData[i + 1]! + 0.0722 * testData[i + 2]!;

const luminance = (testData: readonly number[], region: readonly number[]) => {
  let total = 0;
  let count = 0;
  for (let i = 0; i < testData.length; i += 4) {
    if (luminanceAt(region, i) < 8) continue;
    total += luminanceAt(testData, i);
    count += 1;
  }
  return total / count;
};

describe.each(["splat", "mesh"] as const)("%s tile arrivals", (kind) => {
  it("draws tiles one frame after decoding", async () => {
    const folder = kind + "-independent";
    const tab = await openView(folder);
    try {
      const filePath = (fieldName: string) =>
        `/fixture/${folder}/${fieldName}.glb`;
      const sceneView = arrival(tab);
      await sceneView.runUntilRequested(filePath("left"));
      await sceneView.runUntilRequested(filePath("right"));
      await arrive(tab, filePath("left"));
      await sceneView.settle();
      const initial = (await sceneView.pixels()).counts;
      expect(initial.blue).toBeGreaterThan(20);
      expect(initial.green).toBe(0);

      await arrive(tab, filePath("right"));
      const [firstItem] = await sceneView.frames(1);
      expect(firstItem!.counts.green).toBeGreaterThan(20);
      expect(firstItem!.counts.blue).toBeGreaterThan(20);
    } finally {
      await tab.close();
    }
  });

  it("shows siblings together after staggered uploads", async () => {
    const folder = kind + "-refine";
    const tab = await openView(folder);
    try {
      const filePath = (fieldName: string) =>
        `/fixture/${folder}/${fieldName}.glb`;
      const sceneView = arrival(tab);
      await sceneView.runUntilRequested(filePath("root"));
      await arrive(tab, filePath("root"));
      await sceneView.runUntilRequested(filePath("left"));
      await sceneView.runUntilRequested(filePath("right"));
      await sceneView.settle();
      const parent = await sceneView.pixels();
      expect(parent.counts.red).toBeGreaterThan(20);

      await arrive(tab, filePath("left"));
      const waiting = await sceneView.settle();
      expect(waiting.uploadJobs).toBeGreaterThan(0);
      expect(imagesDiffer((await sceneView.pixels()).data, parent.data)).toBe(
        false,
      );

      await arrive(tab, filePath("right"));
      const [cut, nextValue] = await sceneView.frames(2);
      expect(cut!.tiles).toEqual(expect.arrayContaining(["root/0", "root/1"]));
      expect(imagesDiffer(nextValue!.data, parent.data)).toBe(true);
    } finally {
      await tab.close();
    }
  });
});

describe.each(["splat", "mesh"] as const)("%s refinement", (kind) => {
  const folder = kind + "-deep";
  const filePath = (fieldName: string) => `/fixture/${folder}/${fieldName}.glb`;

  it("keeps the view covered during concurrent transitions", async () => {
    const tab = await openView(folder);
    let stableFrame: number[];
    try {
      const sceneView = arrival(tab);
      await sceneView.runUntilRequested(filePath("root"));
      await arrive(tab, filePath("root"));
      await sceneView.runUntilRequested(filePath("left"));
      await sceneView.runUntilRequested(filePath("right"));
      await sceneView.settle();
      const parent = (await sceneView.pixels()).data;
      const region = (testData: readonly number[]) =>
        luminance(testData, parent);
      const initial = region(parent);
      expect(initial).toBeGreaterThan(100);

      await arrive(tab, filePath("left"));
      await arrive(tab, filePath("right"));
      const firstItem = await sceneView.frames(2);
      expect(firstItem[0]!.tiles).toEqual(
        expect.arrayContaining(["root/0", "root/1"]),
      );
      while (!(await sceneView.requested(filePath("fine"))))
        firstItem.push(...(await sceneView.frames(1)));
      await arrive(tab, filePath("fine"));
      const rest = await sceneView.frames(60);
      const second = rest.findIndex(({ tiles: tileSet }) =>
        tileSet.includes("root/1/0"),
      );
      expect(second).toBeGreaterThanOrEqual(0);
      // Fixed 60 Hz steps make fades deterministic.
      expect(firstItem.length + second).toBeLessThan(120 / (1000 / 60));
      stableFrame = rest.at(-1)!.data;
      const updated = region(stableFrame);
      const minBrightness = Math.min(
        ...[...firstItem, ...rest].map(({ data: testData }) =>
          region(testData),
        ),
      );
      expect(minBrightness).toBeGreaterThan(Math.min(initial, updated) * 0.9);
    } finally {
      await tab.close();
    }

    const direct = await openView(folder);
    try {
      const sceneView = arrival(direct);
      await sceneView.runUntilRequested(filePath("fine"));
      await sceneView.decoded(filePath("fine"));
      await sceneView.settle();
      const { data: testData } = await sceneView.pixels();
      expect(imagesDiffer(testData, stableFrame)).toBe(false);
    } finally {
      await direct.close();
    }
  });
});
