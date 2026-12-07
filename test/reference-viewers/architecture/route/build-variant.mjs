// Builds the example with a read-only probe and optional variant patches.
// usage (cwd = worktree): node build-variant.mjs <flags> <outDir>
//   flags: A (none) or any of
//     B = no streaming emergency collapse (15bcc0b reverted)
//     C = 3D Tiles traversal quality pinned at 1
//     D = no maxUploadBytesPerInteractionFrame in the explorer basemap
//     F = Gaussian boundScale 3 instead of 6
//   E is shorthand for CD.
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();
const require = createRequire(join(root, "package.json"));
const { build } = await import(pathToFileURL(require.resolve("vite")));
const [rawFlags = "A", outDir] = process.argv.slice(2);
if (!outDir) throw new Error("usage: build-variant.mjs <flags> <outDir>");
const flags = new Set(rawFlags.replace("E", "CD"));
const applied = [];

const replace = (source, from, to, label) => {
  if (!source.includes(from))
    throw new Error("missing insertion point: " + label);
  applied.push(label);
  return source.split(from).join(to);
};

const plugin = {
  name: "pacing-probe",
  enforce: "pre",
  transform(source, id) {
    let next = source;
    if (id.endsWith("/examples/vtk/scene/sceneExplorer.ts")) {
      next = replace(
        next,
        "  void initial().catch(",
        `  globalThis.__probe = {
    map, host, viewHost, renderer, memory, gaussian,
    datasets: () => datasets,
    loading: () => loading,
    error: () => sceneError,
  };
  void initial().catch(`,
        "probe",
      );
    }
    if (flags.has("B") && id.endsWith("/src/core/viewGovernor.ts")) {
      next = replace(
        next,
        "(pendingWork() ? STREAMING_COLLAPSE : EMERGENCY_COLLAPSE)",
        "EMERGENCY_COLLAPSE",
        "B:no-streaming-collapse",
      );
    }
    if (flags.has("C") && id.endsWith("/src/tiles3d/member.ts")) {
      next = replace(
        next,
        "memoryConstrained ? 1 : allocation.qualityFraction;",
        "1;",
        "C:traversal-quality-1",
      );
      next = replace(
        next,
        "      allocation.qualityFraction,\n      false,",
        "      1,\n      false,",
        "C:desired-quality-1",
      );
    }
    if (
      flags.has("D") &&
      id.endsWith("/examples/vtk/scene/explorerBasemap.ts")
    ) {
      next = replace(
        next,
        "    maxUploadBytesPerInteractionFrame: 256 * 1024,\n",
        "",
        "D:no-interaction-upload-cap",
      );
    }
    if (flags.has("G") && id.endsWith("/src/tiles3d/member.ts")) {
      next = replace(
        next,
        "if (++missingAncestors > 1) return false;",
        "++missingAncestors;",
        "G:no-ancestor-throttle",
      );
    }
    if (flags.has("G") && id.endsWith("/src/tiles3d/memberTypes.ts")) {
      next = replace(
        next,
        "DEFAULT_TILES3D_CONCURRENCY = 4;",
        "DEFAULT_TILES3D_CONCURRENCY = 16;",
        "G:member-concurrency-16",
      );
    }
    if (flags.has("G") && id.endsWith("/examples/vtk/scene/sceneExplorer.ts")) {
      next = replace(
        next,
        ": { maxConcurrentOperations: 8 }",
        ": { maxConcurrentOperations: 16 }",
        "G:page-concurrency-16",
      );
    }
    if (flags.has("T") && id.endsWith("/src/tiles3d/member.ts")) {
      // Passive selection/admission trace: every refreshSelection pass, the queue filter's
      // exclusions with their state, admission outcomes, cancels/retires, draw-set changes.
      const now = "(performance.timeOrigin + performance.now())";
      next = replace(
        next,
        "  let selectionPasses = 0;\n",
        `  let selectionPasses = 0;
  const __D: any = ((globalThis as any).__memberDbg ??= { passes: [], skipped: 0, events: [] });
  let __P: any = {};
  const __ev = (e: unknown[]) => { if (__D.events.length < 200000) __D.events.push([${now}, ...e]); };
  __D.inspect = () => {
    const ids = new Set<string>([...(traversal?.desiredTileIds ?? []), ...(traversal?.requestedTileIds ?? []), ...adapter.submittedTileIds(), ...demand.keys()]);
    return {
      t: ${now}, selectionPasses, skipped: __D.skipped, refreshing, refreshAgain, drawSetDirty,
      states: [...ids].map((i) => [i, adapter.tileState(i), queue?.state(i)?.status ?? "-", readiness(i), !!demand.get(i)?.retained, !!demand.get(i)?.blocked, unavailableRepresentations.has(i), demand.has(i)]),
      desired: traversal?.desiredTileIds, requested: traversal?.requestedTileIds, drawn: traversal?.drawnTileIds,
      presented: adapter.presentedTileIds?.(), submitted: adapter.submittedTileIds(),
      memoryConstrained, rendererRefusal: String(rendererRefusal ?? ""), resourceState,
      blockedGroups: [...blockedGroupAncestors], unavailable: [...unavailableRepresentations],
      queue: queueSnapshot && { workPending: queueSnapshot.workPending, entries: queueSnapshot.entries?.map((e: any) => [e.id, e.status]) },
    };
  };
`,
        "T:dbg-state",
      );
      next = replace(
        next,
        "      refreshAgain = true;\n",
        "      refreshAgain = true;\n      __D.skipped++;\n",
        "T:skipped",
      );
      next = replace(
        next,
        "      const submission = adapter.submissionRevision();\n",
        `      __P = { t: ${now}, resolvedId, cancels: [], retires: [], adm: [] };\n      const submission = adapter.submissionRevision();\n`,
        "T:pass-start",
      );
      next = replace(
        next,
        "        adapter.cancelTile(id);\n",
        "        __P.cancels.push(id);\n        adapter.cancelTile(id);\n",
        "T:cancel",
      );
      next = replace(
        next,
        `          adapter.retireTile(id, refining.has(id) ? "refining" : "revisit");`,
        `          __P.retires.push(id);\n          adapter.retireTile(id, refining.has(id) ? "refining" : "revisit");`,
        "T:retire",
      );
      next = replace(
        next,
        "      queue.setSelection(\n        nextContentRequests.filter(({ id }) => {",
        `      const __sel = (kept: any[]) => {
        const keep = new Set(kept.map((r) => r.id));
        const ex: Record<string, string> = {};
        for (const { id } of nextContentRequests) if (!keep.has(id)) ex[id] = adapter.tileState(id) + "/" + (queue?.state(id)?.status ?? "-") + (demand.get(id)?.retained ? "/ret" : "") + (unavailableRepresentations.has(id) ? "/unavail" : "") + (demand.get(id)?.blocked ? "/blk" : "");
        __P.kept = [...keep]; __P.excluded = ex;
        return kept;
      };
      queue.setSelection(__sel(
        nextContentRequests.filter(({ id }) => {`,
        "T:queue-filter",
      );
      next = replace(
        next,
        "          return true;\n        }),\n      );\n      const admissionOrder",
        "          return true;\n        })),\n      );\n      const admissionOrder",
        "T:queue-filter-close",
      );
      next = replace(
        next,
        "        const groupOutcome = trySubmitDesiredGroup(id);\n",
        `        const groupOutcome = trySubmitDesiredGroup(id);\n        if (groupOutcome !== undefined) __P.adm.push([id, "group", typeof groupOutcome === "object" ? "refused:" + String((groupOutcome as any).refusal?.message ?? "").slice(0, 60) : groupOutcome]);\n`,
        "T:group",
      );
      next = replace(
        next,
        "            recordSubmission([id], replacement, outcome);\n",
        `            recordSubmission([id], replacement, outcome);\n            __P.adm.push([id, "submit", typeof outcome === "object" ? "refused:" + String((outcome as any).refusal?.message ?? "").slice(0, 60) : outcome]);\n`,
        "T:submit",
      );
      next = replace(
        next,
        "        if (\n          coveredSoonByDesiredDescendants(id) ||",
        `        __P.adm.push([id, "blocked", coveredSoonByDesiredDescendants(id) ? "coveredSoon" : waitingForSiblingBeforeReplacement(id) ? "waitSibling" : "omitOrBlockGroup"]);\n        if (\n          coveredSoonByDesiredDescendants(id) ||`,
        "T:blocked",
      );
      next = replace(
        next,
        "      updateDrawSet(true, unchanged ? next : undefined);\n",
        `      updateDrawSet(true, unchanged ? next : undefined);
      Object.assign(__P, { unchanged, desired: next.desiredTileIds.join(" "), requested: next.requestedTileIds.join(" "), drawn: traversal?.drawnTileIds.join(" "), unavail: [...unavailableRepresentations].join(" "), blockedGroups: [...blockedGroupAncestors].join(" "), blocked: [...demand].filter(([, x]) => x.blocked).map(([i]) => i).join(" "), demand: demand.size, refreshAgain });
      if (__D.passes.length < 60000) __D.passes.push(__P);
`,
        "T:pass-end",
      );
      next = replace(
        next,
        "    unavailableRepresentations.add(id);\n",
        `    __ev(["omit", id]);\n    unavailableRepresentations.add(id);\n`,
        "T:omit",
      );
      next = replace(
        next,
        "    blockedGroupAncestors.add(ancestor);\n",
        `    __ev(["blockGroup", ancestor, id]);\n    blockedGroupAncestors.add(ancestor);\n`,
        "T:blockGroup",
      );
      next = replace(
        next,
        "    adapter.setDrawnTiles(traversal.drawnTileIds);\n",
        `    __ev(["draw", coverage ? "pass" : "reselect", traversal.drawnTileIds.length, traversal.drawnTileIds.slice(0, 40).join(" ")]);\n    adapter.setDrawnTiles(traversal.drawnTileIds);\n`,
        "T:draw",
      );
    }
    const dbgPush =
      "((globalThis as any).__memberDbg ??= { passes: [], skipped: 0, events: [] }).events.push";
    if (flags.has("T") && id.endsWith("/src/tiles3d/gaussianAdapter.ts")) {
      next = replace(
        next,
        "            safeCall(() => options.onAdmissionRefusal?.(cancelled, error));\n",
        `            ${dbgPush}([performance.timeOrigin + performance.now(), "contention", { group: group.map((t) => t.id), cancelled, ceiling: owner.ceiling, ceilingArg: Math.max(0, owner.ceiling - gaussianBytes), gaussianBytes, meshDemand, finalBytes, peakBytes, meshWork: owner.mesh.workState(), meshRequired: owner.mesh.requiredBytes() }]);
            safeCall(() => options.onAdmissionRefusal?.(cancelled, error));\n`,
        "T:gaussian-contention",
      );
      next = replace(
        next,
        `          arenaMemory !== realizedMemory
        ) {
          throw new ResourcePolicyError(
            "renderer",
            projectedCapacity * gpuBytesPerTuple,`,
        `          arenaMemory !== realizedMemory
        ) {
          ${dbgPush}([performance.timeOrigin + performance.now(), "stale-arena-throw", { projectedCapacity, arenaCapacity, arenaCapacityNow: arena.capacity, compact, tiles: nextTiles.length, unsubmitted: [...owners].flatMap((o) => [...o.tiles.values()].filter((t) => !t.submitted).map((t) => t.id)) }]);
          throw new ResourcePolicyError(
            "renderer",
            projectedCapacity * gpuBytesPerTuple,`,
        "T:stale-arena-throw",
      );
      next = replace(
        next,
        "      if (policy) refuse(policy, incomplete);\n",
        `      ${dbgPush}([performance.timeOrigin + performance.now(), "realize-catch", { policy: !!policy, message: String((error as any)?.message ?? error).slice(0, 120), incomplete: incomplete.map((t) => t.id) }]);
      if (policy) refuse(policy, incomplete);\n`,
        "T:realize-catch",
      );
      next = replace(
        next,
        "          if (grows) {\n            reservedArena = reserved[meshEntries.length];",
        `          if (grows) ${dbgPush}([performance.timeOrigin + performance.now(), "submit-grow", { group: group.map((t) => t.id), finalCapacity, previousArenaCapacity: arenaCapacity, compactReplacement }]);
          if (grows) {\n            reservedArena = reserved[meshEntries.length];`,
        "T:submit-grow",
      );
    }
    if (flags.has("T") && id.endsWith("/src/tiles3d/meshAdapter.ts")) {
      next = replace(
        next,
        "        cancelled.push(...cancelPending(entry));\n",
        `        ${dbgPush}([performance.timeOrigin + performance.now(), "mesh-ceiling-cancel", { ceiling: resourceCeilingBytes, committed: committedBytes(), submitted: sumOf(submittedBytes), pooled: sumOf(pooledBytes), pending: sumOf(pendingBytes), entry: entry.id }]);
        cancelled.push(...cancelPending(entry));\n`,
        "T:mesh-ceiling-cancel",
      );
    }
    if (flags.has("R") && id.endsWith("/src/tiles3d/gaussianAdapter.ts")) {
      // Proof variant: a stale speculative arena reservation is replaced by the
      // re-reservation below instead of refusing every unsubmitted tile.
      next = replace(
        next,
        `        if (
          arenaMemory &&
          arenaMemory !== displayedMemory &&
          arenaMemory !== realizedMemory
        ) {
          ${flags.has("T") ? "((globalThis" : "throw"}`,
        `        if (
          false &&
          arenaMemory &&
          arenaMemory !== displayedMemory &&
          arenaMemory !== realizedMemory
        ) {
          ${flags.has("T") ? "((globalThis" : "throw"}`,
        "R:no-stale-arena-refusal",
      );
    }
    if (flags.has("F") && id.endsWith("/src/tiles3d/gaussianAdapter.ts")) {
      next = replace(
        next,
        "    boundScale: 6,",
        "    boundScale: 3,",
        "F:boundScale-3",
      );
    }
    return next === source ? undefined : next;
  },
};

await build({
  configFile: join(root, "examples/vtk/vite.config.ts"),
  // M: unminified with source maps, for attributing CPU profiles.
  build: flags.has("M")
    ? { outDir, emptyOutDir: true, sourcemap: true, minify: false }
    : { outDir, emptyOutDir: true, sourcemap: false },
  logLevel: "warn",
  plugins: [plugin],
});
console.log("BUILT", rawFlags, outDir, applied.join(","));
