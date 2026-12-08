export type TilesetOriginRule = {
  readonly headers?: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, string>>;
};

export type TilesetRequestRules = Readonly<Record<string, TilesetOriginRule>>;

export type TilesetRequestOptions = {
  readonly allowedOrigins?: readonly string[];
  readonly restrictContentToRoot?: boolean;
  readonly requestRules?: TilesetRequestRules;
};

export type TilesetRequestPolicy = {
  readonly rootOrigin: string;
  readonly provider?: "google-maps";
  readonly rootDirectory: string;
  readonly allowedOrigins: readonly string[];
  readonly restrictContentToRoot: boolean;
  readonly requestRules: TilesetRequestRules;
};

type RequestErrorKind = "url" | "origin" | "root" | "rules" | "network";

export class TilesetRequestError extends Error {
  constructor(
    readonly kind: RequestErrorKind,
    readonly path: string,
    message: string,
  ) {
    super(path + ": " + message);
    this.name = "TilesetRequestError";
  }
}

const httpUrl = (value: string, path: string, base?: URL): URL => {
  if (typeof value !== "string" || value.trim().length === 0)
    throw new TilesetRequestError("url", path, "expected an HTTP(S) URL");
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    throw new TilesetRequestError("url", path, "expected an HTTP(S) URL");
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password
  ) {
    throw new TilesetRequestError(
      "url",
      path,
      "expected an HTTP(S) URL without embedded credentials",
    );
  }
  url.hash = "";
  return url;
};

export const tilesetDocumentUrl = (endpoint: string): string => {
  const url = httpUrl(
    endpoint,
    "endpoint",
    new URL(globalThis.location?.href ?? "http://localhost/"),
  );
  if (!/\.json$/iu.test(url.pathname)) {
    url.pathname = url.pathname.replace(/\/+$/u, "") + "/tileset.json";
  }
  return url.href;
};

const canonicalOrigin = (value: string, path: string): string => {
  const url = httpUrl(value, path);
  if (url.origin !== value)
    throw new TilesetRequestError("origin", path, "expected an exact origin");
  return url.origin;
};

const ruleSnapshot = (
  rules: TilesetRequestRules,
  allowedOrigins: readonly string[],
): TilesetRequestRules => {
  const entries = Object.entries(rules).map(([key, rule]) => {
    const origin = canonicalOrigin(key, "requestRules");
    if (!allowedOrigins.includes(origin)) {
      throw new TilesetRequestError(
        "origin",
        "requestRules",
        "origin is outside the allowed set",
      );
    }
    try {
      const headers: Array<[string, string]> = [];
      new Headers(rule.headers).forEach((value, name) => {
        headers.push([name, value]);
      });
      const query = Object.entries(rule.query ?? {});
      for (const [name, value] of query) {
        if (typeof value !== "string") throw new TypeError();
        encodeURIComponent(name);
        encodeURIComponent(value);
      }
      return [
        origin,
        Object.freeze({
          headers: Object.freeze(Object.fromEntries(headers)),
          query: Object.freeze(Object.fromEntries(query)),
        }),
      ] as const;
    } catch {
      throw new TilesetRequestError(
        "rules",
        "requestRules",
        "invalid header or query field",
      );
    }
  });
  return Object.freeze(Object.fromEntries(entries));
};

export const createTilesetRequestPolicy = (
  rootDocumentUrl: string,
  options: TilesetRequestOptions = {},
  provider?: TilesetRequestPolicy["provider"],
): TilesetRequestPolicy => {
  const root = httpUrl(rootDocumentUrl, "endpoint");
  const allowedOrigins = Object.freeze([
    ...new Set([
      root.origin,
      ...(options.allowedOrigins ?? []).map((value) =>
        canonicalOrigin(value, "allowedOrigins"),
      ),
    ]),
  ]);
  return Object.freeze({
    rootOrigin: root.origin,
    provider,
    rootDirectory: new URL(".", root).pathname,
    allowedOrigins,
    restrictContentToRoot: options.restrictContentToRoot ?? false,
    requestRules: ruleSnapshot(options.requestRules ?? {}, allowedOrigins),
  });
};

export const withTilesetRequestRules = (
  policy: TilesetRequestPolicy,
  rules: TilesetRequestRules,
): TilesetRequestPolicy =>
  Object.freeze({
    ...policy,
    requestRules: ruleSnapshot(rules, policy.allowedOrigins),
  });

const authorizeUrl = (
  policy: TilesetRequestPolicy,
  url: URL,
  path: string,
): void => {
  if (!policy.allowedOrigins.includes(url.origin)) {
    throw new TilesetRequestError(
      "origin",
      path,
      "origin is outside the allowed set",
    );
  }
  if (
    policy.restrictContentToRoot &&
    (url.origin !== policy.rootOrigin ||
      !url.pathname.startsWith(policy.rootDirectory) ||
      /%(?:25|2f|5c)/iu.test(url.pathname))
  ) {
    throw new TilesetRequestError(
      "root",
      path,
      "path is outside the tileset root",
    );
  }
};

const queryFields = (url: URL): string[] =>
  url.search ? url.search.slice(1).split("&") : [];

const queryKey = (field: string): string | undefined => {
  if (!field) return undefined;
  const equal = field.indexOf("=");
  const name = equal < 0 ? field : field.slice(0, equal);
  try {
    return decodeURIComponent(name.replaceAll("+", " "));
  } catch {
    return name;
  }
};

export const resolveTilesetRequestUrl = (
  policy: TilesetRequestPolicy,
  reference: string,
  ownerDocumentUrl: string,
  path: string,
): string => {
  const owner = httpUrl(ownerDocumentUrl, path);
  authorizeUrl(policy, owner, path);
  const url = httpUrl(reference, path, owner);
  authorizeUrl(policy, url, path);
  if (owner.origin === url.origin && owner.search) {
    const fields = queryFields(url);
    const authored = new Set(fields.map(queryKey));
    const inherited = queryFields(owner).filter((field) => {
      const key = queryKey(field);
      return key !== undefined && !authored.has(key);
    });
    if (inherited.length) url.search = fields.concat(inherited).join("&");
  }
  return url.href;
};

export type TilesetTransportInit = Omit<RequestInit, "signal"> & {
  readonly signal?: AbortSignal;
};

export const tilesetRequest = (
  policy: TilesetRequestPolicy,
  reference: string,
  signal?: AbortSignal,
): { readonly url: string; readonly init: TilesetTransportInit } => {
  const url = httpUrl(reference, "request");
  authorizeUrl(policy, url, "request");
  const origin = url.origin;
  const rule = Object.hasOwn(policy.requestRules, origin)
    ? policy.requestRules[origin]
    : undefined;
  const query = rule?.query;
  if (query && Object.keys(query).length) {
    const fields = queryFields(url).filter((field) => {
      const key = queryKey(field);
      return key === undefined || !Object.hasOwn(query, key);
    });
    for (const [key, value] of Object.entries(query)) {
      fields.push(encodeURIComponent(key) + "=" + encodeURIComponent(value));
    }
    url.search = fields.join("&");
  }
  return {
    url: url.href,
    init: {
      method: "GET",
      credentials: "omit",
      redirect: "error",
      referrerPolicy:
        policy.provider === "google-maps" ? "origin" : "no-referrer",
      headers: rule?.headers,
      signal,
    },
  };
};

type TilesetRequestFetch<T> = (
  url: string,
  init: TilesetTransportInit,
) => Promise<T>;

const aborted = () =>
  new DOMException("3D Tiles request aborted", "AbortError");

export function fetchTilesetRequest<T>(
  policy: TilesetRequestPolicy,
  url: string,
  fetcher: TilesetRequestFetch<T>,
  signal?: AbortSignal,
): Promise<T>;
export function fetchTilesetRequest(
  policy: TilesetRequestPolicy,
  url: string,
  fetcher?: undefined,
  signal?: AbortSignal,
): Promise<Response>;
export async function fetchTilesetRequest<T>(
  policy: TilesetRequestPolicy,
  url: string,
  fetcher?: TilesetRequestFetch<T>,
  signal?: AbortSignal,
): Promise<Response | T> {
  const request = tilesetRequest(policy, url, signal);
  const fetch = fetcher ?? globalThis.fetch;
  if (typeof fetch !== "function")
    throw new TilesetRequestError("network", "request", "fetch is unavailable");
  if (signal?.aborted) throw aborted();
  try {
    return await fetch(request.url, request.init);
  } catch {
    if (signal?.aborted) throw aborted();
    throw new TilesetRequestError(
      "network",
      "request",
      "network request failed",
    );
  }
}
