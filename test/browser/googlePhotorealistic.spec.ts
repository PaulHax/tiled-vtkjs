import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { Browser, Page } from "playwright";
import { build } from "vite";
import { afterAll, beforeAll, expect, it } from "vitest";

import {
  FIXTURE_CODEC_TILES,
  generateTiles3dFixture,
} from "../../scripts/generateTiles3dFixture.mjs";
import { browserFor, closeBrowsers } from "./browserSession";
import { installGoogleTilesBrowserRoute } from "./googleTilesBrowserRoute.mjs";
import {
  contentPath,
  entryPath,
  FIXTURE_KEY,
  leafPath,
  ROOT_PATH,
  sessionValue,
  startGoogleTilesStandIn,
  withTileCredit,
} from "./googleTilesStandIn.mjs";
import { startStaticServer, type StaticServer } from "./server";

const aerial = "Fixture Aerial";
const cartography = "Fixture Cartography";
const mapping = "Fixture Mapping";
const survey = "Fixture Survey";
const red = [255, 0, 0];
const green = [0, 255, 0];
const blue = [0, 0, 255];
let server: StaticServer;
let browser: Browser;
let directory: string;
let content: Map<number, Buffer>;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "google-tiles-browser-"));
  const pageDirectory = join(directory, "page");
  const tileDirectory = join(directory, "tiles");
  const vtk = resolve("node_modules/@kitware/vtk.js");
  await Promise.all([
    generateTiles3dFixture(tileDirectory),
    build({
      configFile: false,
      logLevel: "silent",
      build: {
        outDir: pageDirectory,
        target: "esnext",
        lib: {
          entry: resolve("test/browser/googlePhotorealisticPage.mjs"),
          fileName: "google-page",
          formats: ["es"],
        },
      },
      resolve: {
        alias: [
          { find: /^@kitware\/vtk\.js\/(.+)$/, replacement: vtk + "/$1.js" },
          { find: "@kitware/vtk.js", replacement: join(vtk, "index.js") },
        ],
      },
    }),
  ]);
  const tile = await readFile(
    join(tileDirectory, "content", FIXTURE_CODEC_TILES.draco + ".glb"),
  );
  content = new Map([
    [1, withTileCredit(tile, cartography + ";" + aerial, [1, 0, 0, 1])],
    [2, withTileCredit(tile, survey + ";" + mapping, [0, 1, 0, 1])],
  ]);
  await Promise.all([
    writeFile(
      join(pageDirectory, "index.html"),
      '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><style>main{display:flex;gap:8px}section{width:192px;height:192px;position:relative}</style><main></main><script type="module" src="/google-page.js"></script>',
    ),
    writeFile(
      join(pageDirectory, "companion.glb"),
      withTileCredit(tile, "Local survey", [0, 0, 1, 1]),
    ),
    writeFile(
      join(pageDirectory, "companion.json"),
      JSON.stringify({
        asset: { version: "1.1" },
        geometricError: 0,
        root: {
          refine: "REPLACE",
          geometricError: 0,
          boundingVolume: { sphere: [0, 0, 0, 60] },
          content: { uri: "companion.glb" },
        },
      }),
    ),
  ]);
  server = await startStaticServer({
    "/dist": resolve("dist"),
    "/draco": resolve("node_modules/@loaders.gl/draco/dist/libs"),
    "/": pageDirectory,
  });
  browser = await browserFor("software");
});

afterAll(async () => {
  await closeBrowsers();
  await server?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

type Provider = Awaited<ReturnType<typeof startGoogleTilesStandIn>>;

const withPage = async (
  action: (
    page: Page,
    provider: Provider,
    rejected: unknown[],
  ) => Promise<void>,
  options?: { foreignChild: string },
) => {
  const provider = await startGoogleTilesStandIn(content, options);
  const context = await browser.newContext({
    serviceWorkers: "block",
    viewport: { width: 680, height: 240 },
  });
  const rejected = await installGoogleTilesBrowserRoute(
    context,
    server.origin,
    provider.origin,
  );
  const page = await context.newPage();
  try {
    await page.goto(server.origin);
    await page.waitForFunction(() => "googleTilesFixture" in window);
    await action(page, provider, rejected);
  } finally {
    await context.close();
    await provider.close();
  }
};

const open = (
  page: Page,
  id: string,
  options: { companion?: boolean; x?: number } = {},
) =>
  page.evaluate(
    ({ id, apiKey, options }) =>
      Reflect.get(window, "googleTilesFixture").open(id, {
        apiKey,
        ...options,
      }),
    { id, apiKey: FIXTURE_KEY, options },
  );

const close = (page: Page, id: string) =>
  page.evaluate(
    (id) => Reflect.get(window, "googleTilesFixture").close(id),
    id,
  );

const stats = (page: Page) =>
  page.evaluate(() => Reflect.get(window, "googleTilesFixture").stats());

const browserStorage = (page: Page) =>
  page.evaluate(async () => ({
    local: Object.keys(localStorage).sort(),
    session: Object.keys(sessionStorage).sort(),
    caches: (await caches.keys()).sort(),
    databases: (await indexedDB.databases()).map(({ name }) => name).sort(),
  }));

const inspect = (page: Page, id: string) =>
  page.evaluate(
    (id) => Reflect.get(window, "googleTilesFixture").inspect(id),
    id,
  );

const colors = (page: Page, id: string) =>
  page.evaluate(
    (id) => Reflect.get(window, "googleTilesFixture").colors(id),
    id,
  );

const waitForPick = (page: Page, id: string, kind = "google") =>
  page.waitForFunction(
    ({ id, kind }) =>
      Reflect.get(window, "googleTilesFixture").inspect(id)[kind] === "hit",
    { id, kind },
  );

const waitForError = async (page: Page, id: string) => {
  await page.waitForFunction(
    (id) => Reflect.get(window, "googleTilesFixture").inspect(id).errors.length,
    id,
  );
  return (await inspect(page, id)).errors[0];
};

const roots = (provider: Provider) =>
  provider.requests.filter((request) => request.path === ROOT_PATH);

const tileResponses = (provider: Provider, generation: number) =>
  provider.requests.filter(
    (request) => request.path === contentPath(generation),
  );

const expectPrivate = (value: unknown) => {
  const text = JSON.stringify(value);
  for (const privateValue of [FIXTURE_KEY, sessionValue(1), sessionValue(2)]) {
    expect(text).not.toContain(privateValue);
  }
};

it("reuses one root after an opening viewer is released and another view remounts", async () => {
  await withPage(async (page, provider, rejected) => {
    const stored = await browserStorage(page);
    const opening = provider.hold(ROOT_PATH);
    try {
      await open(page, "abandoned");
      await opening.received;
      await open(page, "display");
      await close(page, "abandoned");
      opening.release();

      await waitForPick(page, "display");
      expect((await colors(page, "display")).google).toEqual(red);
      await page.evaluate(() =>
        Reflect.get(window, "googleTilesFixture").move("display", 8),
      );
      await page.waitForFunction(() => {
        const state = Reflect.get(window, "googleTilesFixture").inspect(
          "display",
        );
        return state.google === "hit" && Math.abs(state.eye[0] - 8) < 0.001;
      });
      await close(page, "display");

      await open(page, "remount");
      await waitForPick(page, "remount");
      expect((await colors(page, "remount")).google).toEqual(red);
      expect(await stats(page)).toEqual({ state: "ready", rootRequests: 1 });
      const remounted = await inspect(page, "remount");
      expect(remounted.member.rootRequests).toBe(1);
      expect(await browserStorage(page)).toEqual(stored);
      if (process.env.TILED_VTKJS_WEBGPU_HARDWARE === "1") {
        expect(remounted.adapter?.vendor).toBeTruthy();
        expect(remounted.adapter?.architecture).toBeTruthy();
        expect(JSON.stringify(remounted.adapter)).not.toMatch(
          /swiftshader|llvmpipe|software/i,
        );
        console.log("Native WebGPU adapter", JSON.stringify(remounted.adapter));
      }
      expect(roots(provider)).toMatchObject([
        { query: "?key=" + FIXTURE_KEY, status: 200 },
      ]);
      expect(tileResponses(provider, 1)).toHaveLength(2);
      expect(
        provider.requests.find(({ path }) => path === entryPath(1))?.query,
      ).toBe(
        "?session=" +
          sessionValue(1) +
          "&region=fixture%20area&key=" +
          FIXTURE_KEY,
      );
      expect(
        provider.requests.find(({ path }) => path === leafPath(1))?.query,
      ).toBe(
        "?signature=leaf%2Bvalue&session=" +
          sessionValue(1) +
          "&region=fixture%20area&key=" +
          FIXTURE_KEY,
      );
      expect(tileResponses(provider, 1)).toMatchObject([
        {
          query:
            "?signature=tile%2Bvalue&session=" +
            sessionValue(1) +
            "&region=fixture%20area&key=" +
            FIXTURE_KEY,
        },
        {
          query:
            "?signature=tile%2Bvalue&session=" +
            sessionValue(1) +
            "&region=fixture%20area&key=" +
            FIXTURE_KEY,
        },
      ]);
      expect(
        provider.requests.every(
          ({ cookie, referrer }) => !cookie && referrer === server.origin + "/",
        ),
      ).toBe(true);
      expect(rejected).toEqual([]);
      expectPrivate(await inspect(page, "remount"));
    } finally {
      opening.release();
    }
  });
});

it("refreshes concurrent expiry once and keeps the unrelated member and cameras", async () => {
  await withPage(async (page, provider) => {
    const held = [
      provider.hold(contentPath(1)),
      provider.hold(contentPath(1)),
      provider.hold(contentPath(1), { retainGeneration: true }),
    ];
    let replacement: ReturnType<Provider["hold"]> | undefined;
    try {
      // The provider binds its gates to content requests in arrival order.
      await open(page, "west", { companion: true, x: -8 });
      const west = await held[0]!.received;
      await open(page, "east", { x: 8 });
      const east = await held[1]!.received;
      await open(page, "late", { x: 0 });
      await held[2]!.received;
      await waitForPick(page, "west", "local");
      const westEye = (await inspect(page, "west")).eye;
      const eastEye = (await inspect(page, "east")).eye;
      replacement = provider.hold(ROOT_PATH);
      provider.expire();
      held[0]!.release();
      held[1]!.release();
      await replacement.received;
      expect([west.status, east.status]).toEqual([400, 400]);
      expect(roots(provider)).toHaveLength(2);
      expect(await stats(page)).toEqual({ state: "opening", rootRequests: 2 });

      replacement.release();
      for (const view of ["west", "east", "late"])
        await waitForPick(page, view);
      expect(await colors(page, "west")).toEqual({
        google: green,
        local: blue,
      });
      expect((await colors(page, "east")).google).toEqual(green);
      expect((await inspect(page, "west")).eye).toEqual(westEye);
      expect((await inspect(page, "east")).eye).toEqual(eastEye);
      expect((await inspect(page, "west")).local).toBe("hit");
      held[2]!.release();
      expect((await held[2]!.responded).status).toBe(200);
      await waitForPick(page, "late");
      expect((await colors(page, "late")).google).toEqual(green);
      expect(tileResponses(provider, 2)).toHaveLength(3);
      expect((await inspect(page, "late")).attributions).toContainEqual({
        text: "Google Maps",
        provider: "google-maps",
        sources: [mapping, survey],
      });
      expect(roots(provider)).toHaveLength(2);
      expect(await stats(page)).toEqual({ state: "ready", rootRequests: 2 });
      expectPrivate(await inspect(page, "late"));
    } finally {
      replacement?.release();
      for (const gate of held) gate.release();
    }
  });
});

it.each([503, "disconnect"] as const)(
  "opens a later view after a transient Google root failure (%s)",
  async (failure) => {
    await withPage(async (page, provider) => {
      if (failure === "disconnect") provider.disconnectOnce(ROOT_PATH);
      else provider.rejectOnce(ROOT_PATH, failure, "Temporarily unavailable");
      await open(page, "unavailable");
      const error = await waitForError(page, "unavailable");
      expect(error).toMatchObject({ name: "GooglePhotorealisticRootError" });
      expect(error.status).toBe(failure === "disconnect" ? undefined : failure);
      expectPrivate(error);
      await close(page, "unavailable");
      await open(page, "available");
      expect(
        await Promise.race([
          waitForPick(page, "available").then(() => "picked"),
          waitForError(page, "available"),
        ]),
      ).toEqual("picked");
      expect((await colors(page, "available")).google).toEqual(red);
      expect(roots(provider)).toHaveLength(2);
    });
  },
);

it("reports a denied root safely and does not charge a second mount", async () => {
  await withPage(async (page, provider) => {
    provider.rejectOnce(ROOT_PATH, 403, "Invalid key " + FIXTURE_KEY);
    await open(page, "first-denial");
    const error = await waitForError(page, "first-denial");
    expect(error).toMatchObject({
      name: "GooglePhotorealisticRootError",
      status: 403,
    });
    expectPrivate(error);
    await close(page, "first-denial");
    await open(page, "second-denial");
    expect(await waitForError(page, "second-denial")).toMatchObject({
      name: "GooglePhotorealisticRootError",
      status: 403,
    });
    expect(roots(provider)).toHaveLength(1);
    expect(await stats(page)).toEqual({ state: "failed", rootRequests: 1 });
  });
});

it.each([400, 403])(
  "keeps the root when a descendant reports ordinary HTTP %i",
  async (status) => {
    await withPage(async (page, provider) => {
      provider.rejectOnce(
        contentPath(1),
        status,
        "Invalid request " + FIXTURE_KEY + " " + sessionValue(1),
      );
      await open(page, "failure");
      const error = await waitForError(page, "failure");
      expect(error.status).toBe(status);
      expectPrivate(error);
      expect(roots(provider)).toHaveLength(1);
      expect(await stats(page)).toEqual({ state: "ready", rootRequests: 1 });
    });
  },
);

it("retries a disconnected tile without purchasing another root", async () => {
  await withPage(async (page, provider) => {
    provider.disconnectOnce(contentPath(1));
    await open(page, "offline");
    await waitForPick(page, "offline");
    expect((await colors(page, "offline")).google).toEqual(red);
    expect(tileResponses(provider, 1)).toMatchObject([
      { disconnected: true },
      { status: 200, disconnected: false },
    ]);
    expect(roots(provider)).toHaveLength(1);
    expect(await stats(page)).toEqual({ state: "ready", rootRequests: 1 });
  });
});

it("blocks foreign references and redirects before sending either protected query value", async () => {
  const foreign = await startGoogleTilesStandIn(content);
  try {
    await withPage(
      async (page, provider, rejected) => {
        await open(page, "foreign");
        const error = await waitForError(page, "foreign");
        expect(error.name).toBe("TilesetRequestError");
        expectPrivate(error);
        expect(roots(provider)).toHaveLength(1);
        expect(rejected).toEqual([]);
      },
      {
        foreignChild:
          foreign.origin + leafPath(1) + "?session=" + sessionValue(1),
      },
    );
    await withPage(async (page, provider, rejected) => {
      provider.redirectOnce(contentPath(1), foreign.origin + contentPath(1));
      await open(page, "redirect");
      await waitForPick(page, "redirect");
      expect(tileResponses(provider, 1).map(({ status }) => status)).toEqual([
        307, 200,
      ]);
      expectPrivate(await inspect(page, "redirect"));
      expect(roots(provider)).toHaveLength(1);
      expect(rejected).toEqual([]);
    });
    expect(foreign.requests).toEqual([]);
  } finally {
    await foreign.close();
  }
});

it("shows the Google Maps mark and only the credits for currently displayed tiles", async () => {
  await withPage(async (page, provider) => {
    await open(page, "credits", { companion: true });
    const view = page.locator('[data-view="credits"]');
    const logo = view.getByRole("img", { name: "Google Maps", exact: true });
    const group = view.getByRole("complementary", {
      name: "Map attribution",
      exact: true,
    });
    await logo.waitFor();
    await logo.evaluate((image: HTMLImageElement) => image.decode());
    await group.getByText("Data sources", { exact: true }).click();
    const sources = group.getByRole("listitem");
    await sources.nth(1).waitFor();
    expect(await sources.allTextContents()).toEqual([aerial, cartography]);
    await waitForPick(page, "credits");
    await waitForPick(page, "credits", "local");
    expect(await colors(page, "credits")).toEqual({
      google: red,
      local: blue,
    });

    await page.evaluate(() =>
      Reflect.get(window, "googleTilesFixture").setVisible("credits", false),
    );
    await logo.waitFor({ state: "hidden" });
    await group.waitFor({ state: "hidden" });
    expect((await inspect(page, "credits")).local).toBe("hit");
    expect((await inspect(page, "credits")).attributions).toContainEqual({
      text: "Local survey",
    });

    await page.evaluate(() =>
      Reflect.get(window, "googleTilesFixture").setVisible("credits", true),
    );
    await logo.waitFor();
    await close(page, "credits");
    await logo.waitFor({ state: "hidden" });
    expect(roots(provider)).toHaveLength(1);
    expectPrivate(await stats(page));
  });
});
