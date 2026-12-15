import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import type { Browser } from "playwright";
import { build } from "vite";

import { browserFor, closeBrowsers } from "./browserSession";
import { startStaticServer, type StaticServer } from "./server";

export type FixtureBuild = {
  name: string;
  entry: string | Readonly<Record<string, string>>;
  html?: Readonly<Record<string, string>>;
};

export type FixturePageOptions = FixtureBuild & {
  at?: string;
  mounts?: Readonly<Record<string, string>>;
  files?: Readonly<Record<string, string>>;
};

export type FixturePage = {
  directory: string;
  server: StaticServer;
  browser: Browser;
  url: (filePath?: string) => string;
  close: () => Promise<void>;
};

export const buildFixturePage = async ({
  name: fieldName,
  entry: sample,
  html: markup = {},
}: FixtureBuild): Promise<string> => {
  const folder = await mkdtemp(resolve(tmpdir(), fieldName + "-"));
  try {
    await build({
      base: "./",
      configFile: false,
      logLevel: "silent",
      build: {
        outDir: folder,
        target: "esnext",
        lib:
          typeof sample === "string"
            ? { entry: resolve(sample), fileName: "fixture", formats: ["es"] }
            : {
                entry: Object.fromEntries(
                  Object.entries(sample).map(([keyName, filePath]) => [
                    keyName,
                    resolve(filePath),
                  ]),
                ),
                fileName: (_format, keyName) => keyName + ".js",
                formats: ["es"],
              },
      },
    });
    for (const [fixturePath, responseBody] of Object.entries(markup))
      await writeFile(resolve(folder, fixturePath), responseBody, "utf8");
    return folder;
  } catch (cause) {
    await rm(folder, { recursive: true, force: true });
    throw cause;
  }
};

export const openFixturePage = async ({
  at: lookup = "/fixture",
  mounts = {},
  files: paths = {},
  ...page
}: FixturePageOptions): Promise<FixturePage> => {
  const folder = await buildFixturePage(page);
  let httpServer: StaticServer | undefined;
  const dispose = async () => {
    try {
      await closeBrowsers();
    } finally {
      await httpServer?.close();
      await rm(folder, { recursive: true, force: true });
    }
  };
  try {
    // First match wins, so mount narrower paths first.
    httpServer = await startStaticServer(
      { ...mounts, [lookup]: folder },
      paths,
    );
    const chromiumInstance = await browserFor("software");
    const baseOrigin = httpServer.origin;
    const mount = lookup.endsWith("/") ? lookup : lookup + "/";
    return {
      directory: folder,
      server: httpServer,
      browser: chromiumInstance,
      url: (filePath = "") => new URL(mount + filePath, baseOrigin).href,
      close: dispose,
    };
  } catch (cause) {
    await dispose();
    throw cause;
  }
};

export const SURFACE_FIXTURE_HTML = `<!doctype html>
<style>html,body,#view{margin:0;width:192px;height:128px}</style>
<div id="view"></div><script type="module" src="fixture.js"></script>`;

export const canvasFixture = (
  width: number,
  height: number,
  block = false,
) => `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">
<style>html,body{margin:0}main,canvas{${block ? "display:block;" : ""}width:${width}px;height:${height}px}</style>
<main><canvas></canvas></main>
<script type="module" src="./fixture.js"></script>`;
