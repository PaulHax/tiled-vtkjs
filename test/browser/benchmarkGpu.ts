import { spawn } from "node:child_process";
import { once } from "node:events";

import type { BrowserType } from "playwright";

import { launchHeadlessGpu, type HeadlessGpu } from "./headlessGpu.ts";

export async function launchBenchmarkGpu(
  chromium: BrowserType,
): Promise<HeadlessGpu & { renderer: string }> {
  const gpu = await launchHeadlessGpu(chromium);
  try {
    const cdp = await gpu.browser.newBrowserCDPSession();
    const { gpu: info } = await cdp.send("SystemInfo.getInfo");
    await cdp.detach();
    const renderer = String(info.auxAttributes?.glRenderer ?? "");
    if (!/NVIDIA.*RTX 3000 Ada/i.test(renderer)) {
      throw new Error("Expected NVIDIA RTX 3000 Ada, found " + renderer);
    }
    return { ...gpu, renderer };
  } catch (error) {
    await gpu.close();
    throw error;
  }
}

export async function withMachineLock<T>(
  execute: () => Promise<T>,
): Promise<T> {
  const lock = process.env.TILED_VTKJS_MACHINE_LOCK;
  if (!lock)
    throw new Error(
      "Set TILED_VTKJS_MACHINE_LOCK to the shared benchmark lock",
    );
  const holder = spawn(
    "flock",
    ["-x", "--", lock, "sh", "-c", "echo LOCKED; cat > /dev/null"],
    {
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  try {
    await Promise.race([
      once(holder.stdout, "data"),
      once(holder, "exit").then(([code]: unknown[]) => {
        throw new Error("flock exited " + code);
      }),
    ]);
    return await execute();
  } finally {
    holder.stdin.end();
  }
}
