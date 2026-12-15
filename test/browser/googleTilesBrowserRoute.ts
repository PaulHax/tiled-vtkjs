import type { BrowserContext } from "playwright";

export type BlockedRequest = {
  origin: string;
  containedKey: boolean;
  containedSession: boolean;
};

export const GOOGLE_FIXTURE_ORIGIN = "https://tile.googleapis.com";

export const installGoogleTilesBrowserRoute = async (
  ctx: BrowserContext,
  appOrigin: string,
  providerOrigin: string,
): Promise<BlockedRequest[]> => {
  const provider = new URL(providerOrigin);
  if (provider.protocol !== "http:" || provider.hostname !== "127.0.0.1")
    throw new TypeError("The synthetic provider must be on loopback");
  const blocked: BlockedRequest[] = [];
  await ctx.route("**/*", async (route) => {
    const request = route.request();
    const destination = new URL(request.url());
    if (destination.origin === appOrigin) {
      await route.continue();
      return;
    }
    if (destination.origin !== GOOGLE_FIXTURE_ORIGIN) {
      blocked.push({
        origin: destination.origin,
        containedKey: destination.searchParams.has("key"),
        containedSession: destination.searchParams.has("session"),
      });
      await route.abort("blockedbyclient");
      return;
    }
    const local = new URL(provider);
    local.pathname = destination.pathname;
    local.search = destination.search;
    try {
      const sourceHeaders = await request.allHeaders();
      const headers: Record<string, string> = {};
      for (const name of ["origin", "referer", "cookie"]) {
        const sample = sourceHeaders[name];
        if (sample) headers[name] = sample;
      }
      const response = await fetch(local, {
        method: request.method(),
        headers,
        redirect: "manual",
      });
      await route.fulfill({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: Buffer.from(await response.arrayBuffer()),
      });
    } catch {
      await route.abort("failed").catch(() => {});
    }
  });
  return blocked;
};
