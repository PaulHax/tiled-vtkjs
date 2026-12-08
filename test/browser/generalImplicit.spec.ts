import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { Browser } from "playwright";
import type { TilesetInspection } from "tiled-vtkjs/tiles3d";
import sharp from "sharp";
import { build } from "vite";
import { afterAll, beforeAll, expect, it } from "vitest";

import {
  childSubtreePath,
  externalBufferPath,
  tileContentPaths,
  tileSamples,
  writeGeneralImplicitFixture,
} from "../fixtures/generalImplicit.mjs";
import {
  browserFor,
  closeBrowsers,
  collectPageFailures,
} from "./browserSession";
import { startStaticServer, type StaticServer } from "./server";

type Point = readonly [number, number, number];
type Pixel = readonly [number, number];
type FixtureScene = {
  inspect(): Promise<TilesetInspection>;
  pixels(points: readonly Point[]): readonly Pixel[];
  picked(points: readonly Point[]): Promise<readonly Point[]>;
};
declare global {
  interface Window {
    generalImplicitScene?: FixtureScene;
  }
}

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

let browser: Browser;
let directory: string;
let server: StaticServer;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "general-implicit-browser-"));
  const fixture = join(directory, "fixture");
  await writeGeneralImplicitFixture(fixture);
  const vtk = resolve("node_modules/@kitware/vtk.js");
  const app = join(directory, "app");
  await build({
    configFile: false,
    logLevel: "silent",
    build: {
      outDir: app,
      target: "esnext",
      lib: {
        entry: resolve("test/browser/generalImplicitPage.mjs"),
        fileName: "general-implicit",
        formats: ["es"],
      },
    },
    resolve: {
      alias: [
        { find: /^@kitware\/vtk\.js\/(.+)$/, replacement: vtk + "/$1.js" },
        { find: "@kitware/vtk.js", replacement: join(vtk, "index.js") },
      ],
    },
  });
  await writeFile(
    join(app, "index.html"),
    '<!doctype html><style>body{margin:0}main{width:320px;height:280px}</style><link rel="icon" href="data:,"/><main></main><script type="module" src="/general-implicit.js"></script>',
  );
  server = await startStaticServer(
    { "/fixture": fixture, "/": app },
    { "/worker.js": resolve("dist/tiles3dDecodeWorker.classic.js") },
  );
  browser = await browserFor("software");
});

afterAll(async () => {
  await closeBrowsers();
  await server?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

it("renders and picks both authored contents below a nested octree and a sibling quadtree", async () => {
  const page = await browser.newPage({ viewport: { width: 320, height: 280 } });
  const failures = collectPageFailures(page);
  const externalBuffer = deferred();
  const release = deferred();
  const observed = new Set<string>();
  const successful = new Set<string>();
  const path = (url: string) => new URL(url).pathname;
  const fixturePath = (relative: string) => "/fixture/" + relative;
  page.on("request", (request) => observed.add(path(request.url())));
  page.on("response", (response) => {
    if (response.ok()) successful.add(path(response.url()));
  });
  try {
    await page
      .context()
      .route("**" + fixturePath(externalBufferPath), async (route) => {
        externalBuffer.resolve();
        await release.promise;
        await route.continue();
      });
    await page.goto(server.origin);
    await Promise.race([
      externalBuffer.promise,
      page
        .getByRole("alert")
        .waitFor()
        .then(async () => {
          throw new Error(
            (await page.getByRole("alert").textContent()) ??
              "Implicit scene failed",
          );
        }),
    ]);
    expect(observed.has(fixturePath(childSubtreePath))).toBe(false);
    expect(observed.has(fixturePath(tileContentPaths[0]!))).toBe(false);
    release.resolve();

    const points = tileSamples.map(({ point }) => point as unknown as Point);
    await page.waitForFunction(
      () =>
        window.generalImplicitScene !== undefined ||
        document.querySelector('[role="alert"]') !== null,
    );
    const picks = await page.evaluate(async (coordinates) => {
      const error = document.querySelector('[role="alert"]');
      if (error) throw new Error(error.textContent ?? "Implicit scene failed");
      const scene = window.generalImplicitScene!;
      const failure = new Promise<never>((_, reject) => {
        new MutationObserver((_, observer) => {
          const alert = document.querySelector('[role="alert"]');
          if (!alert) return;
          observer.disconnect();
          reject(new Error(alert.textContent ?? "Implicit scene failed"));
        }).observe(document.body, { childList: true });
      });
      return Promise.race([scene.picked(coordinates), failure]);
    }, points);
    expect(picks).toHaveLength(points.length);
    for (const [index, point] of points.entries()) {
      for (const [axis, coordinate] of point.entries())
        expect(picks[index]![axis]).toBeCloseTo(coordinate, 4);
    }
    const samplePixels = await page.evaluate(
      (coordinates) => window.generalImplicitScene!.pixels(coordinates),
      points,
    );
    const screenshot = await page.locator("main canvas").screenshot();
    const { data, info } = await sharp(screenshot)
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    for (const [index, [x, y]] of samplePixels.entries()) {
      const offset =
        (Math.round(y) * info.width + Math.round(x)) * info.channels;
      const expected = tileSamples[index]!.channel;
      for (let channel = 0; channel < 3; channel++) {
        const value = data[offset + channel]!;
        if (channel === expected) expect(value).toBeGreaterThan(180);
        else expect(value).toBeLessThan(30);
      }
    }
    expect(
      [...successful].filter((item) => item.includes("/content/")).sort(),
    ).toEqual(tileContentPaths.map(fixturePath).sort());
    expect(successful.has(fixturePath(childSubtreePath))).toBe(true);
    expect(successful.has(fixturePath(externalBufferPath))).toBe(true);

    const inspection = await page.evaluate(() =>
      window.generalImplicitScene!.inspect(),
    );
    expect(inspection).toMatchObject({
      version: "1.1",
      tilingSchemes: ["OCTREE", "QUADTREE"],
      refinementModes: ["REPLACE"],
      unsupported: [],
      truncated: true,
    });
    expect(failures).toEqual([]);
  } finally {
    release.resolve();
    await page.close();
  }
});
