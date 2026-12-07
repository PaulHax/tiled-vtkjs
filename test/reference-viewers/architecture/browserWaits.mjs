export const isPublishedIdle = () =>
  document.querySelector("#viewer")?.dataset.scenePending === "false";

export const waitForExplorerDataset = (page, timeout) =>
  page.locator("#dataset-list > .dataset-card").first().waitFor({ timeout });

export const waitForPublishedIdle = (
  page,
  { minMs = 0, idleMs = 1000, maxMs = 60_000 } = {},
) =>
  page.evaluate(
    ({ minMs, idleMs, maxMs }) =>
      new Promise((resolve) => {
        const viewer = document.querySelector("#viewer");
        if (!viewer) throw new Error("The page has no viewer");
        const start = performance.now();
        let idleSince;
        let stabilityTimer;
        const finish = (value) => {
          observer.disconnect();
          clearTimeout(deadline);
          clearTimeout(stabilityTimer);
          resolve(value);
        };
        const check = (changes = []) => {
          clearTimeout(stabilityTimer);
          if (
            viewer.dataset.scenePending !== "false" ||
            changes.some(({ oldValue }) => oldValue === "true")
          ) {
            idleSince = undefined;
          }
          if (viewer.dataset.scenePending !== "false") return;

          const now = performance.now();
          idleSince ??= now;
          const remaining = Math.max(
            minMs - (now - start),
            idleMs - (now - idleSince),
          );
          if (remaining <= 0) finish(Math.round(now - start));
          else stabilityTimer = setTimeout(check, remaining);
        };
        const observer = new MutationObserver(check);
        const deadline = setTimeout(() => finish(null), maxMs);
        observer.observe(viewer, {
          attributes: true,
          attributeFilter: ["data-scene-pending"],
          attributeOldValue: true,
        });
        check();
      }),
    { minMs, idleMs, maxMs },
  );

// Install after the page's grab function and output buffer have been set up.
export function installPeriodicReadbacks() {
  let active;
  const stop = async () => {
    const current = active;
    active = undefined;
    if (!current) return;
    clearTimeout(current.timer);
    await current.pending;
  };
  globalThis.__grabStop = stop;
  globalThis.__grabEvery = async (
    tag,
    fastMs = 250,
    fastFor = 9000,
    slowMs = 1000,
  ) => {
    await stop();
    const epoch = () => performance.timeOrigin + performance.now();
    const start = epoch();
    const current = {};
    active = current;
    const tick = () => {
      current.pending = Promise.resolve()
        .then(() => globalThis.__grab(tag))
        .catch((error) => {
          globalThis.__grabs.push({ t: epoch(), tag, err: String(error) });
        });
      void current.pending.then(() => {
        if (active === current) {
          current.timer = setTimeout(
            tick,
            epoch() - start < fastFor ? fastMs : slowMs,
          );
        }
      });
    };
    tick();
  };
}
