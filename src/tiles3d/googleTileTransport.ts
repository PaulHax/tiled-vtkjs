import {
  readMemoryResponse,
  type BufferedResponse,
} from "../core/memoryResponse";

export const GOOGLE_TILESET_ORIGIN = "https://tile.googleapis.com";
export const GOOGLE_TILESET_ROOT =
  GOOGLE_TILESET_ORIGIN + "/v1/3dtiles/root.json";

const MAX_ERROR_BYTES = 16 * 1024;
const EXPIRED_SESSION =
  /\bsession(?: token| identifier)? (?:has )?expired\b|\bexpired (?:3d tiles )?session(?: token| identifier)?\b/iu;

type ErrorResponse = BufferedResponse & {
  readonly status: number;
};

export class GoogleTileSessionExpiredError extends Error {
  constructor() {
    super("Google Maps tile session expired");
    this.name = "GoogleTileSessionExpiredError";
  }
}

export const checkGoogleTileSession = async (
  url: string,
  response: ErrorResponse,
  signal?: AbortSignal,
): Promise<void> => {
  if (response.status !== 400) return;
  const reference = new URL(url);
  if (
    reference.origin !== GOOGLE_TILESET_ORIGIN ||
    !reference.pathname.startsWith("/v1/3dtiles/") ||
    !reference.searchParams.get("session")
  ) {
    return;
  }

  let error:
    | { readonly status?: unknown; readonly message?: unknown }
    | undefined;
  try {
    const bytes = await readMemoryResponse(response, undefined, signal, {
      maximumBytes: MAX_ERROR_BYTES,
      error: () =>
        new Error("Google Maps response exceeds the error body limit"),
    });
    const document = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    ) as {
      readonly error?: {
        readonly status?: unknown;
        readonly message?: unknown;
      };
    } | null;
    error = document?.error;
  } catch {
    signal?.throwIfAborted();
    return;
  }
  if (
    error?.status === "INVALID_ARGUMENT" &&
    typeof error.message === "string" &&
    EXPIRED_SESSION.test(error.message)
  ) {
    throw new GoogleTileSessionExpiredError();
  }
};
