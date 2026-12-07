export type MemoryDomain = "cpu" | "renderer" | "work";

/** A configured accounting refusal, independent of allocation or decode failure. */
export class ResourcePolicyError extends Error {
  readonly domain: MemoryDomain;
  readonly requestedBytes: number;
  readonly limitBytes: number;
  readonly retryable: boolean;
  readonly operationBytes?: number;

  constructor(
    domain: MemoryDomain,
    requestedBytes: number,
    limitBytes: number,
    retryable = false,
    operationBytes?: number,
  ) {
    super(
      `${domain} memory requires ${requestedBytes} bytes; configured limit is ${limitBytes} bytes`,
    );
    this.name = "ResourcePolicyError";
    this.domain = domain;
    this.requestedBytes = requestedBytes;
    this.limitBytes = limitBytes;
    this.retryable = retryable;
    this.operationBytes = operationBytes;
  }
}

export type MemoryWork = {
  resize(bytes: number): void;
  bytes(): number;
};
