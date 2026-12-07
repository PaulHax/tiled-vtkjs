import { readTileTransport, retryTileResponse } from "./tileResponse";

export const TILE_REQUEST_ATTEMPTS = 4;
export const TILE_REQUEST_TIMEOUT_MS = 30_000;

export const tileRetryDelayMs = (failures: number): number =>
  250 * 2 ** (failures - 1);

export class TileAttemptsExhausted extends Error {
  constructor(
    readonly attempts: number,
    readonly detail: string,
    options?: ErrorOptions,
  ) {
    super(detail + " after " + attempts + " attempts", options);
    this.name = "TileAttemptsExhausted";
  }
}

export const exhaustedTileRequest = (error: unknown): TileAttemptsExhausted =>
  new TileAttemptsExhausted(
    TILE_REQUEST_ATTEMPTS,
    error instanceof Error ? error.message : String(error),
    { cause: error },
  );

const waitToRetry = (delay: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, delay);
    signal?.addEventListener("abort", abort, { once: true });
  });

/** Fetches performed within a worker cannot use the scene's network queue. */
export const retryTileRequest = async <T>(
  description: string,
  read: (signal: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> => {
  for (let attempt = 1; ; attempt += 1) {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(TILE_REQUEST_TIMEOUT_MS);
    const attemptSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      return await readTileTransport(description, () => read(attemptSignal));
    } catch (error) {
      signal?.throwIfAborted();
      if (!retryTileResponse(error)) throw error;
      if (attempt === TILE_REQUEST_ATTEMPTS) throw exhaustedTileRequest(error);
      await waitToRetry(tileRetryDelayMs(attempt), signal);
    }
  }
};
