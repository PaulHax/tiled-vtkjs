/** Headers and query values scoped to one origin. */
export type OriginRule = {
  readonly headers?: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, string>>;
};

/** Key rules by origin, including the scheme and any nondefault port. */
export type RequestRules = Readonly<Record<string, OriginRule>>;

export type RequestPolicyErrorKind = "url" | "origin" | "rules";

export type RequestPolicyFailure = (
  category: RequestPolicyErrorKind,
  filePath: string,
  detail: string,
) => Error;

export type RequestTransportInit = Omit<RequestInit, "signal"> & {
  readonly signal?: AbortSignal;
};

/** Each loader supplies its own error type. */
export const requestPolicyChecks = (fail: RequestPolicyFailure) => {
  const httpUrl = (item: string, filePath: string, base?: URL): URL => {
    if (typeof item !== "string" || !item.trim())
      throw fail("url", filePath, "expected a valid HTTP(S) URL");
    let resourceUrl: URL;
    try {
      resourceUrl = new URL(item, base);
    } catch {
      throw fail("url", filePath, "expected a valid HTTP(S) URL");
    }
    if (
      (resourceUrl.protocol !== "https:" && resourceUrl.protocol !== "http:") ||
      resourceUrl.username ||
      resourceUrl.password
    ) {
      throw fail(
        "url",
        filePath,
        "expected HTTP(S) without a username or password",
      );
    }
    resourceUrl.hash = "";
    return resourceUrl;
  };

  const canonicalOrigin = (item: string, filePath: string): string => {
    const url = httpUrl(item, filePath);
    if (url.origin !== item)
      throw fail(
        "origin",
        filePath,
        "expected a canonical origin without a path",
      );
    return url.origin;
  };

  const checkOrigin = (
    trustedOrigins: readonly string[],
    resourceUrl: URL,
    filePath: string,
  ): void => {
    if (!trustedOrigins.includes(resourceUrl.origin))
      throw fail("origin", filePath, "origin is outside the allowlist");
  };

  const copyRules = (
    requestRules: RequestRules,
    trustedOrigins: readonly string[],
  ): RequestRules => {
    const validated = Object.entries(requestRules).map(([key, rule]) => {
      const baseOrigin = canonicalOrigin(key, "requestRules");
      if (!trustedOrigins.includes(baseOrigin)) {
        throw fail("origin", "requestRules", "origin is outside the allowlist");
      }
      try {
        const headers: Array<[string, string]> = [];
        new Headers(rule.headers).forEach((item, fieldName) => {
          headers.push([fieldName, item]);
        });
        const params = Object.entries(rule.query ?? {});
        for (const [fieldName, inputValue] of params) {
          if (typeof inputValue !== "string") throw new TypeError();
          encodeURIComponent(fieldName);
          encodeURIComponent(inputValue);
        }
        return [
          baseOrigin,
          Object.freeze({
            headers: Object.freeze(Object.fromEntries(headers)),
            query: Object.freeze(Object.fromEntries(params)),
          }),
        ] as const;
      } catch {
        throw fail(
          "rules",
          "requestRules",
          "invalid header or query parameter",
        );
      }
    });
    return Object.freeze(Object.fromEntries(validated));
  };

  return {
    httpUrl,
    canonicalOrigin,
    authorizeOrigin: checkOrigin,
    ruleSnapshot: copyRules,
  };
};

export const queryFields = (resourceUrl: URL): string[] =>
  resourceUrl.search ? resourceUrl.search.slice(1).split("&") : [];

export const queryKey = (fieldKey: string): string | undefined => {
  if (!fieldKey) return undefined;
  const separator = fieldKey.indexOf("=");
  const name = separator < 0 ? fieldKey : fieldKey.slice(0, separator);
  try {
    return decodeURIComponent(name.replaceAll("+", " "));
  } catch {
    return name;
  }
};

/**
 * Send only the configured credentials. Block redirects to other destinations.
 */
export const ruledRequest = (
  requestRules: RequestRules,
  resourceUrl: URL,
  referrerPolicy: ReferrerPolicy,
  abortSignal?: AbortSignal,
): { readonly url: string; readonly init: RequestTransportInit } => {
  const { origin } = resourceUrl;
  const rule = Object.hasOwn(requestRules, origin)
    ? requestRules[origin]
    : undefined;
  const params = rule?.query;
  const overrides = params && Object.entries(params);
  if (params && overrides?.length) {
    // Preserve the original encoding of signed parameters we leave alone.
    const fields = queryFields(resourceUrl).filter((fieldKey) => {
      const lookupKey = queryKey(fieldKey);
      return lookupKey === undefined || !Object.hasOwn(params, lookupKey);
    });
    for (const [key, value] of overrides) {
      fields.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
    }
    resourceUrl.search = fields.join("&");
  }
  return {
    url: resourceUrl.href,
    init: {
      method: "GET",
      credentials: "omit",
      redirect: "error",
      referrerPolicy,
      headers: rule?.headers,
      signal: abortSignal,
    },
  };
};
