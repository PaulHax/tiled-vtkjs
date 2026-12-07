import { writeFile } from "node:fs/promises";
import { once } from "node:events";
import { gzipSync } from "node:zlib";

export const startChromeTrace = async (context, page, startup = false) => {
  const cdp = await context.newCDPSession(page);
  await cdp.send("Tracing.start", {
    transferMode: "ReturnAsStream",
    traceConfig: {
      includedCategories: [
        "blink.user_timing",
        "cc",
        "viz",
        "gpu",
        "benchmark",
        ...(startup
          ? [
              "devtools.timeline",
              "toplevel",
              "v8",
              "disabled-by-default-devtools.timeline",
              "disabled-by-default-v8.cpu_profiler",
            ]
          : []),
      ],
    },
  });
  return async (file) => {
    try {
      const completed = once(cdp, "Tracing.tracingComplete");
      await cdp.send("Tracing.end");
      const [{ stream, dataLossOccurred }] = await completed;
      if (!stream) throw new Error("Chrome did not return a trace stream");
      const chunks = [];
      for (;;) {
        const { data, eof, base64Encoded } = await cdp.send("IO.read", {
          handle: stream,
        });
        chunks.push(Buffer.from(data, base64Encoded ? "base64" : "utf8"));
        if (eof) break;
      }
      await cdp.send("IO.close", { handle: stream });
      await writeFile(file, gzipSync(Buffer.concat(chunks)));
      return {
        dataLossOccurred,
        bytes: chunks.reduce((n, chunk) => n + chunk.length, 0),
      };
    } finally {
      await cdp.detach();
    }
  };
};
