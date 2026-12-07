import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { once } from "node:events";
import { createGzip } from "node:zlib";

export const startChromeTrace = async (context, page, startup = false) => {
  const cdp = await context.newCDPSession(page);
  await cdp.send("Tracing.start", {
    transferMode: "ReturnAsStream",
    traceConfig: {
      includedCategories: startup
        ? [
            "blink.user_timing",
            "devtools.timeline",
            "toplevel",
            "v8",
            "gpu",
            "disabled-by-default-devtools.timeline",
            "disabled-by-default-v8.cpu_profiler",
          ]
        : ["blink.user_timing", "cc", "viz", "gpu", "benchmark"],
    },
  });
  return async (file) => {
    try {
      const completed = once(cdp, "Tracing.tracingComplete");
      await cdp.send("Tracing.end");
      const [{ stream, dataLossOccurred }] = await completed;
      if (!stream) throw new Error("Chrome did not return a trace stream");
      let bytes = 0;
      const trace = async function* () {
        for (;;) {
          const { data, eof, base64Encoded } = await cdp.send("IO.read", {
            handle: stream,
            size: 4 * 1024 * 1024,
          });
          const chunk = Buffer.from(data, base64Encoded ? "base64" : "utf8");
          bytes += chunk.length;
          yield chunk;
          if (eof) break;
        }
      };
      try {
        await pipeline(
          Readable.from(trace()),
          createGzip(),
          createWriteStream(file),
        );
      } finally {
        await cdp.send("IO.close", { handle: stream });
      }
      return { dataLossOccurred, bytes };
    } finally {
      await cdp.detach();
    }
  };
};
