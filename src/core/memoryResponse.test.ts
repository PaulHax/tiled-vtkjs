import { expect, it } from "vitest";
import { ResourcePolicyError } from "./memoryResources";
import { readMemoryResponse } from "./memoryResponse";

it("waits for the response to acknowledge cancellation after the byte limit is exceeded", async () => {
  let acknowledge!: () => void;
  let cancelling!: () => void;
  const started = new Promise<void>((resolve) => {
    cancelling = resolve;
  });
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      cancelling();
      return new Promise<void>((resolve) => {
        acknowledge = resolve;
      });
    },
  });
  let settled = false;
  const read = readMemoryResponse(
    {
      headers: { get: () => "16" },
      body,
      arrayBuffer: async () => {
        throw new Error("refused body must not be buffered");
      },
    },
    {
      bytes: () => 2,
      resize(bytes) {
        if (bytes > 8) throw new ResourcePolicyError("work", bytes, 8);
      },
    },
  ).finally(() => {
    settled = true;
  });
  const rejected = expect(read).rejects.toBeInstanceOf(ResourcePolicyError);
  await started;
  expect(settled).toBe(false);
  acknowledge();
  await rejected;
});
