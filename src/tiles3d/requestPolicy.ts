import type { BufferedResponse } from "../core/memoryResponse";
import {
  requestPolicyChecks,
  queryFields,
  queryKey,
  ruledRequest,
  type RequestPolicyErrorKind,
  type RequestRules,
  type RequestTransportInit,
} from "../core/stream/requestPolicy";
import { TileResponseError, TileTransportError } from "../core/tileResponse";
import { checkGoogleTileSession } from "./googleTileTransport";

export type TilesetRequestOptions = {
  readonly allowedOrigins?: readonly string[];
  readonly restrictContentToRoot?: boolean;
  readonly requestRules?: RequestRules;
};

export type TilesetRequestPolicy = {
  readonly rootOrigin: string;
  readonly provider?: "google-maps";
  readonly rootDirectory: string;
  readonly allowedOrigins: readonly string[];
  readonly restrictContentToRoot: boolean;
  readonly requestRules: RequestRules;
};

type RequestFailure = RequestPolicyErrorKind | "root" | "network";

export class TilesetRequestError extends Error {
  constructor(
    readonly kind: RequestFailure,
    readonly path: string,
    message: string,
  ) {
    super(path + ": " + message);
    this.name = "TilesetRequestError";
  }
}

const {
  httpUrl: parseHttpUrl,
  canonicalOrigin,
  authorizeOrigin: checkOrigin,
  ruleSnapshot: copyRules,
} = requestPolicyChecks(
  (kind, filePath, detail) => new TilesetRequestError(kind, filePath, detail),
);

export const tilesetDocumentUrl = (endpoint: string): string => {
  const url = parseHttpUrl(
    endpoint,
    "endpoint",
    new URL(globalThis.location?.href ?? "http://localhost/"),
  );
  return url.href;
};

export const createTilesetRequestPolicy = (
  rootDocumentUrl: string,
  options: TilesetRequestOptions = {},
  provider?: TilesetRequestPolicy["provider"],
): TilesetRequestPolicy => {
  const root = parseHttpUrl(rootDocumentUrl, "endpoint");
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
    requestRules: copyRules(options.requestRules ?? {}, allowedOrigins),
  });
};

export const withTilesetRequestRules = (
  policy: TilesetRequestPolicy,
  rules: RequestRules,
): TilesetRequestPolicy =>
  Object.freeze({
    ...policy,
    requestRules: copyRules(rules, policy.allowedOrigins),
  });

const authorizeUrl = (
  policy: TilesetRequestPolicy,
  url: URL,
  path: string,
): void => {
  checkOrigin(policy.allowedOrigins, url, path);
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

export const resolveTilesetRequestUrl = (
  policy: TilesetRequestPolicy,
  reference: string,
  ownerDocumentUrl: string,
  path: string,
): string => {
  const owner = parseHttpUrl(ownerDocumentUrl, path);
  authorizeUrl(policy, owner, path);
  const url = parseHttpUrl(reference, path, owner);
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

export const tilesetRequest = (
  policy: TilesetRequestPolicy,
  reference: string,
  signal?: AbortSignal,
): { readonly url: string; readonly init: RequestTransportInit } => {
  const url = parseHttpUrl(reference, "request");
  authorizeUrl(policy, url, "request");
  return ruledRequest(
    policy.requestRules,
    url,
    policy.provider === "google-maps" ? "origin" : "no-referrer",
    signal,
  );
};

type TilesetRequestFetch<T> = (
  url: string,
  init: RequestTransportInit,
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

type BodyResponse = BufferedResponse & {
  readonly ok: boolean;
  readonly status: number;
};

type ResponseConfig<T> = {
  readonly fetcher?: TilesetRequestFetch<T>;
  /** Customize authentication errors for HTTP 401 and 403. */
  readonly authorizationError?: (status: 401 | 403) => Error;
};

/**
 * Report transport failures separately. For HTTP errors check Google session
 * expiry and cancel the response body.
 */
export const fetchTilesetResponse = async <T extends BodyResponse = Response>(
  requestPolicy: TilesetRequestPolicy,
  resourceUrl: string,
  caption: string,
  abortSignal: AbortSignal,
  settings: ResponseConfig<T> = {},
): Promise<T> => {
  const pendingRequest = settings.fetcher
    ? fetchTilesetRequest(
        requestPolicy,
        resourceUrl,
        settings.fetcher,
        abortSignal,
      )
    : (fetchTilesetRequest(
        requestPolicy,
        resourceUrl,
        undefined,
        abortSignal,
      ) as Promise<BodyResponse> as Promise<T>);
  const reply = await pendingRequest.catch((cause: unknown) => {
    if (cause instanceof TilesetRequestError && cause.kind === "network")
      throw new TileTransportError(caption + " request failed");
    throw cause;
  });
  if (reply.ok) return reply;
  if (requestPolicy.provider === "google-maps")
    await checkGoogleTileSession(resourceUrl, reply, abortSignal);
  void reply.body?.cancel().catch(() => {});
  if (
    settings.authorizationError &&
    (reply.status === 401 || reply.status === 403)
  )
    throw settings.authorizationError(reply.status);
  throw new TileResponseError(caption, reply.status);
};
