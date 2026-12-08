export class TileResponseError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message + " returned HTTP " + status);
    this.name = "TileResponseError";
  }
}

export class TileTransportError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TileTransportError";
  }
}

export const retryTileStatus = (status: number): boolean =>
  status === 408 || status === 429 || status >= 500;

export const retryTileResponse = (error: unknown): boolean =>
  error instanceof TileTransportError ||
  (error instanceof TileResponseError && retryTileStatus(error.status));

export const readTileTransport = async <T>(
  description: string,
  read: () => Promise<T>,
): Promise<T> => {
  try {
    return await read();
  } catch (cause) {
    if (
      cause instanceof TypeError ||
      (cause instanceof Error && cause.name === "TimeoutError")
    )
      throw new TileTransportError(description + ": " + cause.message, {
        cause,
      });
    throw cause;
  }
};
