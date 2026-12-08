export const GOOGLE_FIXTURE_ORIGIN = "https://tile.googleapis.com";

export const installGoogleTilesBrowserRoute = async (
  context,
  appOrigin,
  providerOrigin,
) => {
  const provider = new URL(providerOrigin);
  if (provider.protocol !== "http:" || provider.hostname !== "127.0.0.1")
    throw new TypeError("The synthetic provider must be on loopback");
  const blocked = [];
  await context.route("**/*", async (route) => {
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
      const headers = {};
      for (const name of ["origin", "referer", "cookie"]) {
        if (sourceHeaders[name]) headers[name] = sourceHeaders[name];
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
