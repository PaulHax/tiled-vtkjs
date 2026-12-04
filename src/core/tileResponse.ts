export class TileResponseError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(`${message} returned HTTP ${status}`);
  }
}

export const retryTileResponse = (error: unknown): boolean =>
  error instanceof TileResponseError
    ? error.status === 408 || error.status === 429 || error.status >= 500
    : error instanceof TypeError;
