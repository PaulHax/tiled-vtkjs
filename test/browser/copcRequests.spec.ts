import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";

import { Copc } from "copc";
import type { Browser } from "playwright";
import sharp from "sharp";
import { afterAll, beforeAll, expect, it } from "vitest";

import { browserFor, closeBrowsers, FIXTURES } from "./browserSession";
import { buildFixturePage } from "./fixturePage";
import { startStaticServer, type StaticServer } from "./server";

type CopcRequestsWindow = {
  copcRequests: {
    issuedStarting(lineStarts: readonly number[]): Promise<string[]>;
  };
};

const fixturePath = join(FIXTURES, "multipage.copc.laz");
const interval = (begin: number, stop: number) => `bytes=${begin}-${stop - 1}`;
const start = (prefix: string) => Number(prefix.slice(6).split("-")[0]);

let chromiumInstance: Browser;
let httpServer: StaticServer;
let folder = "";
const visited: string[] = [];
const requestListeners = new Set<() => void>();
const waitForRange = (found: () => boolean) =>
  new Promise<void>((fulfill) => {
    const validate = () => {
      if (!found()) return;
      requestListeners.delete(validate);
      fulfill();
    };
    requestListeners.add(validate);
    validate();
  });
const requestGates = new Map<number, PromiseWithResolvers<void>>();

beforeAll(async () => {
  folder = await buildFixturePage({
    name: "copc-requests",
    entry: {
      fixture: "test/browser/copcRequestsPage.ts",
      worker: "examples/vtk/copc.worker.ts",
    },
    html: {
      "index.html":
        '<!doctype html><style>body{margin:0}#view{width:128px;height:128px}</style><div id="view"></div><output></output><script type="module" src="./fixture.js"></script>',
    },
  });
  httpServer = await startStaticServer(
    { "/dist": resolve("dist"), "/fixture": folder },
    { "/multipage.copc.laz": fixturePath },
    undefined,
    undefined,
    undefined,
    (filePath, headers) => {
      if (filePath !== "/multipage.copc.laz" || !headers.range) return;
      visited.push(headers.range);
      for (const wake of requestListeners) wake();
      return requestGates.get(start(headers.range))?.promise;
    },
  );
  chromiumInstance = await browserFor("software");
});

afterAll(async () => {
  for (const gate of requestGates.values()) gate.resolve();
  await closeBrowsers();
  await httpServer?.close();
  if (folder) await rm(folder, { recursive: true, force: true });
});

it("reads the root in three requests before refining", async () => {
  const { header: prefix, info } = await Copc.create(fixturePath);
  const rootPage = await Copc.loadHierarchyPage(
    fixturePath,
    info.rootHierarchyPage,
  );
  const treeRoot = rootPage.nodes["0-0-0-0"]!;
  const firstPages = Object.values(rootPage.pages).map((tab) => tab!);
  const initialNodes = [];
  const nextPages = [];
  for (const tab of firstPages) {
    const { nodes, pages: pageList } = await Copc.loadHierarchyPage(
      fixturePath,
      tab,
    );
    initialNodes.push(...Object.values(nodes).map((node) => node!));
    nextPages.push(...Object.values(pageList).map((tab) => tab!));
  }
  for (const tab of [...firstPages, ...nextPages])
    requestGates.set(tab.pageOffset, Promise.withResolvers());

  const tab = await chromiumInstance.newPage();
  const reportedErrors: string[] = [];
  tab.on("pageerror", (error) => reportedErrors.push(error.message));
  try {
    await tab.goto(new URL("/fixture/index.html", httpServer.origin).href);
    const out = tab.locator("output");
    await tab
      .locator("output[data-drawn=true], output[data-error]")
      .first()
      .waitFor({ state: "attached" })
      .catch((cause) => {
        throw new Error(reportedErrors.join("\n"), { cause });
      });
    expect(await out.getAttribute("data-error")).toBeNull();
    const rootPageRange = interval(
      info.rootHierarchyPage.pageOffset,
      info.rootHierarchyPage.pageOffset + info.rootHierarchyPage.pageLength,
    );
    // The header locates the root without scanning EVLRs.
    expect(
      visited.filter((header) => !requestGates.has(start(header))),
    ).toEqual([
      interval(0, 65536),
      rootPageRange,
      interval(
        treeRoot.pointDataOffset,
        treeRoot.pointDataOffset + treeRoot.pointDataLength,
      ),
    ]);
    expect(prefix.evlrCount).toBeGreaterThan(firstPages.length);
    const { data: testData } = await sharp(
      await tab.locator("canvas").screenshot(),
    )
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const lit = testData.filter(
      (sample, itemIndex) => itemIndex % 4 !== 3 && sample > 32,
    ).length;
    expect(lit, "visible points from the root").toBeGreaterThan(0);

    // Group adjacent hierarchy ranges.
    const firstOffsets = firstPages.map(
      ({ pageOffset: offsetInPage }) => offsetInPage,
    );
    await waitForRange(() =>
      visited.some((prefix) => firstOffsets.includes(start(prefix))),
    );
    const initialEnd = Math.max(
      ...firstPages.map(
        ({ pageOffset: offsetInPage, pageLength }) => offsetInPage + pageLength,
      ),
    );
    expect(
      visited.filter((prefix) => firstOffsets.includes(start(prefix))),
    ).toEqual([interval(Math.min(...firstOffsets), initialEnd)]);
    for (const offset of firstOffsets) requestGates.get(offset)!.resolve();

    const secondOffsets = nextPages.map(
      ({ pageOffset: offsetInPage }) => offsetInPage,
    );
    const issued = await tab.evaluate(
      (lineStarts) =>
        (window as unknown as CopcRequestsWindow).copcRequests.issuedStarting(
          lineStarts,
        ),
      secondOffsets,
    );
    const firstSecondPage = issued.findIndex((prefix) =>
      secondOffsets.includes(start(prefix)),
    );
    const pointRanges = initialNodes.map(
      ({ pointDataOffset, pointDataLength }) =>
        interval(pointDataOffset, pointDataOffset + pointDataLength),
    );
    expect(issued.slice(0, firstSecondPage)).toEqual(
      expect.arrayContaining(pointRanges),
    );
    await waitForRange(() =>
      pointRanges.every((node) => visited.includes(node)),
    );

    for (const offset of secondOffsets) requestGates.get(offset)!.resolve();
    await tab
      .locator(`output[data-points="${prefix.pointCount}"], output[data-error]`)
      .first()
      .waitFor({ state: "attached" });
    expect(await out.getAttribute("data-error")).toBeNull();

    const initialRange = { begin: Math.min(...firstOffsets), end: initialEnd };
    const remaining = nextPages.filter(
      ({ pageOffset: offsetInPage, pageLength }) =>
        offsetInPage < initialRange.begin ||
        offsetInPage + pageLength > initialRange.end,
    );
    expect(
      visited.filter((prefix) => secondOffsets.includes(start(prefix))),
    ).toEqual([
      interval(
        Math.min(
          ...remaining.map(({ pageOffset: offsetInPage }) => offsetInPage),
        ),
        Math.max(
          ...remaining.map(
            ({ pageOffset: offsetInPage, pageLength }) =>
              offsetInPage + pageLength,
          ),
        ),
      ),
    ]);
    const pageReads = visited.filter((header) =>
      requestGates.has(start(header)),
    );
    expect(pageReads.length).toBe(2);
  } finally {
    await tab.close();
  }
});
