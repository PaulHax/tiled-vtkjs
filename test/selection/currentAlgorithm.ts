/**
 * The current 3D Tiles selection: the real `createTilesetTraversal` driven by
 * a synchronous model of `member.ts` refresh/admission/release, the mesh
 * adapter's pending/submitted/pooled states and the content queue's decoded
 * LRU. Modelled for a mesh member (no `presented` coverage callbacks):
 *
 * - `refreshSelection` on camera change, quality change, decoded arrival and
 *   upload completion, with re-entrant refreshes coalesced as in the member;
 * - demand release: tiles no longer requested have their upload cancelled
 *   and, unless drawn, are retired into the reuse pool; pooled tiles are
 *   restored synchronously when requested again;
 * - queue selection with the one-missing-ancestor throttle, decoded cache
 *   eviction of unselected entries;
 * - single admission with replacement claims, group admission under a
 *   submitted ancestor (the ancestor is destroyed when the group lands),
 *   ceiling refusal, `blockGroupUnder`, `omitRepresentation`, and the
 *   `memoryConstrained` collapse with its desired-signature release;
 * - drawn set = traversal `drawnTileIds` filtered by submitted tiles.
 *
 * With `splat`, the Gaussian adapter's differences: content is published
 * asynchronously (`presented` lags the drawn set by `publishFrames`, and the
 * screen shows the published set), the traversal receives `presented` and
 * `presentedCoverage`, published tiles keep their demand while not refining,
 * retired tiles are destroyed instead of pooled, and group admission keeps
 * its replaced ancestor.
 *
 * Not modelled: the shared memory pool's per-member grants (the ceiling is a
 * fixed byte cap), the submission scheduler's per-frame byte budget (every
 * upload takes `uploadFrames`), request grace periods (unwanted fetches abort
 * immediately), retries and failures, subtree loading (hierarchies are fully
 * available), and the governor (quality comes from a trace).
 */

import type { SceneCamera } from "../../src/core/sceneCamera";
import { sameSelectionCamera } from "../../src/core/selectionCamera";
import {
  createTilesetTraversal,
  type TileReadiness,
  type TilesetTraversalResult,
} from "../../src/tiles3d/traversal";
import type { AlgorithmSetup, SimAlgorithm } from "./algorithm";

export const DEFAULT_DECODED_CACHE_BYTES = 128 * 1024 * 1024;

type Blocked = {
  readonly replacement: string | null;
  readonly group: boolean;
};
type Demand = { blocked?: Blocked };
type Pending = {
  readonly id: string;
  readonly readyFrame: number;
  readonly replacementIds: readonly string[];
  group?: Pending[];
  cancelled: boolean;
};
type Outcome = "queued" | "failed" | "blocked";

const ancestorIds = (id: string): string[] => {
  const ancestors: string[] = [];
  for (let cut = id.indexOf("/"); cut !== -1; cut = id.indexOf("/", cut + 1))
    ancestors.push(id.slice(0, cut));
  return ancestors.reverse();
};

export type CurrentAlgorithmOptions = {
  readonly name?: string;
  readonly decodedCacheBytes?: number;
  readonly splat?: { readonly publishFrames: number };
};

export const createCurrentAlgorithm = (
  setup: AlgorithmSetup,
  options: CurrentAlgorithmOptions = {},
): SimAlgorithm => {
  const { tileset, errorTargetPx, uploadFrames } = setup;
  const ceiling = setup.cacheBytes;
  const decodedCap = options.decodedCacheBytes ?? DEFAULT_DECODED_CACHE_BYTES;
  const traverse = createTilesetTraversal();
  const bytesOf = (id: string) => tileset.bytes.get(id) ?? 0;
  const rootId = tileset.root.id;
  const splat = options.splat;

  // Content queue.
  let selection: string[] = [];
  let selectionSet = new Set<string>();
  const decoded = new Map<string, number>();
  let decodedBytes = 0;
  const enforceDecodedCache = (): void => {
    for (const [id, size] of decoded) {
      if (decodedBytes <= decodedCap) return;
      if (selectionSet.has(id)) continue;
      decoded.delete(id);
      decodedBytes -= size;
    }
  };
  const touchDecoded = (id: string): void => {
    const size = decoded.get(id);
    if (size === undefined) return;
    decoded.delete(id);
    decoded.set(id, size);
  };

  // Mesh adapter.
  const submitted = new Map<string, number>();
  const pending = new Map<string, Pending>();
  const pooled = new Map<string, number>();
  const claims = new Map<string, string>();
  let submittedBytes = 0;
  let pendingBytes = 0;
  let pooledBytes = 0;
  let submissionRevision = 0;
  const reserved = () => submittedBytes + pendingBytes + pooledBytes;
  const tileState = (id: string) =>
    submitted.has(id) ? "submitted" : pending.has(id) ? "queued" : "absent";

  const trimPool = (additional = 0): void => {
    for (const [id, size] of pooled) {
      if (reserved() + additional <= ceiling) return;
      pooled.delete(id);
      pooledBytes -= size;
    }
  };
  const admit = (id: string): void => {
    const size = bytesOf(id);
    submitted.set(id, size);
    submittedBytes += size;
    submissionRevision += 1;
  };
  const withdraw = (id: string): boolean => {
    const size = submitted.get(id);
    if (size === undefined) return false;
    submitted.delete(id);
    submittedBytes -= size;
    submissionRevision += 1;
    return true;
  };
  const dropPending = (entry: Pending): void => {
    if (entry.cancelled) return;
    entry.cancelled = true;
    pending.delete(entry.id);
    pendingBytes -= bytesOf(entry.id);
    for (const id of entry.replacementIds)
      if (claims.get(id) === entry.id) claims.delete(id);
  };
  const cancelTile = (id: string): boolean => {
    const entry = pending.get(id);
    if (!entry) return false;
    for (const member of entry.group ?? [entry]) dropPending(member);
    return true;
  };
  const retireTile = (id: string): void => {
    if (cancelTile(id)) return;
    if (!withdraw(id)) return;
    if (splat) return;
    const size = bytesOf(id);
    pooled.set(id, size);
    pooledBytes += size;
    trimPool();
  };
  const restoreTile = (id: string): "restored" | "absent" => {
    const size = pooled.get(id);
    if (size === undefined) return "absent";
    pooled.delete(id);
    pooledBytes -= size;
    admit(id);
    return "restored";
  };
  const hold = (id: string, replacementIds: readonly string[]): Pending => {
    const entry: Pending = {
      id,
      readyFrame: frame + uploadFrames,
      replacementIds,
      cancelled: false,
    };
    pending.set(id, entry);
    pendingBytes += bytesOf(id);
    for (const replacement of replacementIds) claims.set(replacement, id);
    return entry;
  };
  const normalizeReplacements = (
    id: string | null,
    replacementIds: readonly string[],
  ) =>
    [...new Set(replacementIds)].filter(
      (r) => r !== id && submitted.has(r) && !claims.has(r),
    );
  const sumBytes = (ids: readonly string[]) =>
    ids.reduce((sum, id) => sum + bytesOf(id), 0);

  const submitTile = (
    id: string,
    replacementIds: readonly string[],
  ): Outcome => {
    if (pending.has(id) || submitted.has(id)) return "queued";
    if (restoreTile(id) === "restored") {
      onAdmitted(id);
      return "queued";
    }
    const size = bytesOf(id);
    trimPool(size);
    const normalized = normalizeReplacements(id, replacementIds);
    if (reserved() + size - sumBytes(normalized) > ceiling) return "blocked";
    hold(id, normalized);
    return "queued";
  };
  const submitGroup = (
    ids: readonly string[],
    replacementIds: readonly string[],
  ): Outcome => {
    if (ids.some((id) => pending.has(id) || submitted.has(id))) return "failed";
    const normalized = normalizeReplacements(null, replacementIds);
    const groupBytes = sumBytes(ids);
    trimPool(groupBytes);
    if (reserved() + groupBytes - sumBytes(normalized) > ceiling)
      return "blocked";
    const group = ids.map((id, index) =>
      hold(id, index === ids.length - 1 ? normalized : []),
    );
    for (const entry of group) entry.group = group;
    return "queued";
  };

  // Member.
  const demand = new Map<string, Demand>();
  const blockedGroupAncestors = new Set<string>();
  const unavailable = new Set<string>();
  let memoryConstrained = false;
  let constrainedSignature: string | null = null;
  let traversal: TilesetTraversalResult | null = null;
  let camera: SceneCamera | null = null;
  let quality = 1;
  let frame = 0;
  let refreshing = false;
  let refreshAgain = false;
  let passes = 0;
  let visits = 0;
  let drawnSet = new Set<string>();
  // Gaussian publication: what the screen shows and what is being published.
  let presented = new Set<string>();
  let publishing: {
    readonly ids: ReadonlySet<string>;
    readonly done: number;
  } | null = null;
  const held = () => new Set([...presented].filter((id) => submitted.has(id)));
  const presentedCoverage = () => {
    if (!splat) return undefined;
    const ids = held();
    if (!ids.size) return undefined;
    return {
      held: ids,
      accepts: (candidates: readonly string[]) =>
        candidates.every((id) => submitted.has(id)),
    };
  };

  const readiness = (id: string): TileReadiness => {
    visits += 1;
    if (submitted.has(id)) return "submitted";
    if (demand.get(id)?.blocked || unavailable.has(id)) return "failed";
    if (pending.has(id)) return "loading";
    if (decoded.has(id)) return "decoded";
    if (selectionSet.has(id)) return "loading";
    return "unloaded";
  };

  const select = (
    maximumScreenSpaceErrorPx: number,
    qualityFraction: number,
    honourBlocked = true,
  ): TilesetTraversalResult => {
    passes += 1;
    return traverse({
      root: tileset.traversalRoot,
      camera: camera!,
      maximumScreenSpaceErrorPx:
        maximumScreenSpaceErrorPx / Math.max(qualityFraction, 0.05),
      modelMatrix: tileset.modelMatrix,
      readiness,
      ...(splat
        ? {
            presented: (id: string) => presented.has(id),
            ...(honourBlocked
              ? { presentedCoverage: presentedCoverage() }
              : {}),
          }
        : {}),
      unavailable: (id) => unavailable.has(id),
      ...(honourBlocked && blockedGroupAncestors.size > 0
        ? { refinable: (id: string) => !blockedGroupAncestors.has(id) }
        : {}),
      subtrees: tileset.subtrees,
    });
  };
  const maximumSse = () =>
    memoryConstrained ? Number.MAX_VALUE : errorTargetPx;
  const qualityFraction = () => (memoryConstrained ? 1 : quality);

  const desiredDescendants = (id: string): string[] => {
    const prefix = `${id}/`;
    return (traversal?.desiredTileIds ?? []).filter((c) =>
      c.startsWith(prefix),
    );
  };
  const submittedAncestors = (id: string) =>
    ancestorIds(id).filter((a) => submitted.has(a));
  const replacedDescendants = (id: string) => {
    const prefix = `${id}/`;
    return [...submitted.keys()].filter((s) => s.startsWith(prefix));
  };
  const replacementsForAdmission = (id: string): string[] => {
    const replacements = replacedDescendants(id);
    for (const ancestor of submittedAncestors(id)) {
      const desired = desiredDescendants(ancestor);
      if (
        desired.length > 0 &&
        desired.every((c) => c === id || submitted.has(c))
      )
        return [...replacements, ancestor];
    }
    return replacements;
  };
  const coveredSoonByDesiredDescendants = (id: string) => {
    const descendants = desiredDescendants(id);
    return (
      descendants.length > 0 &&
      descendants.every((c) => tileState(c) !== "absent" || decoded.has(c))
    );
  };
  const waitingForSiblingBeforeReplacement = (id: string) =>
    submittedAncestors(id).some((ancestor) =>
      desiredDescendants(ancestor).some((c) => {
        if (c === id) return false;
        const state = tileState(c);
        if (state === "submitted") return false;
        if (demand.get(c)?.blocked) return false;
        return (
          state === "queued" ||
          decoded.has(c) ||
          (demand.has(c) && readiness(c) !== "failed")
        );
      }),
    );
  const rememberRefusal = (
    ids: readonly string[],
    replacement: string | null,
  ): void => {
    for (const id of ids) {
      const tile = demand.get(id);
      if (tile) tile.blocked = { replacement, group: ids.length > 1 };
    }
  };
  const recordSubmission = (
    ids: readonly string[],
    replacement: string,
    outcome: Outcome,
  ): void => {
    if (outcome === "queued") {
      for (const id of ids) {
        const tile = demand.get(id);
        if (tile) tile.blocked = undefined;
      }
    } else if (outcome === "blocked") rememberRefusal(ids, replacement);
  };
  const unconstrainedSignature = (): string | null =>
    camera
      ? select(errorTargetPx, quality, false).desiredTileIds.join("\n")
      : null;
  const blockGroupUnder = (id: string): void => {
    const ancestor = ancestorIds(id).find(
      (c) =>
        !unavailable.has(c) &&
        tileset.tileById.get(c)?.contentUrl !== undefined,
    );
    if (ancestor === undefined || blockedGroupAncestors.has(ancestor)) return;
    blockedGroupAncestors.add(ancestor);
    constrainedSignature = unconstrainedSignature();
    refreshSelection();
  };
  const omitRepresentation = (id: string): void => {
    if (unavailable.has(id)) return;
    unavailable.add(id);
    blockedGroupAncestors.delete(id);
    refreshSelection();
  };
  const clearBudgetConstraint = (): void => {
    memoryConstrained = false;
    blockedGroupAncestors.clear();
    constrainedSignature = null;
    for (const tile of demand.values()) tile.blocked = undefined;
  };
  const retryIfDesiredSelectionChanged = (): void => {
    if (!memoryConstrained && blockedGroupAncestors.size === 0) return;
    if (constrainedSignature === unconstrainedSignature()) return;
    clearBudgetConstraint();
  };

  const trySubmitDesiredGroup = (id: string): Outcome | undefined => {
    if (!traversal?.desiredTileIds.includes(id)) return undefined;
    const ancestor = submittedAncestors(id)[0];
    if (!ancestor) return undefined;
    const desired = desiredDescendants(ancestor).filter(
      (c) => tileState(c) !== "submitted",
    );
    if (desired.length < 2) return undefined;
    const replacement = [ancestor, ...desired].join("\n");
    if (
      desired.some((c) => {
        const blocked = demand.get(c)?.blocked;
        return (
          blocked?.replacement === null || blocked?.replacement === replacement
        );
      })
    )
      return undefined;
    for (const c of desired) {
      if (tileState(c) !== "absent" || !decoded.has(c)) return undefined;
    }
    const outcome = submitGroup(desired, [ancestor]);
    recordSubmission(desired, replacement, outcome);
    if (outcome === "blocked") {
      const oversized = desired.filter((c) => bytesOf(c) > ceiling);
      if (oversized.length) for (const c of oversized) omitRepresentation(c);
      else blockGroupUnder(id);
    }
    return outcome;
  };

  const updateDrawSet = (coverage?: TilesetTraversalResult): void => {
    if (!camera) return;
    traversal = coverage ?? select(maximumSse(), qualityFraction());
    drawnSet = new Set(
      traversal.drawnTileIds.filter((id) => submitted.has(id)),
    );
  };

  const setQueueSelection = (ids: string[]): void => {
    selection = ids;
    selectionSet = new Set(ids);
    for (const id of ids) touchDecoded(id);
    enforceDecodedCache();
  };

  const refreshSelection = (resolvedId?: string): void => {
    if (refreshing) {
      refreshAgain = true;
      return;
    }
    refreshing = true;
    try {
      if (!camera) return;
      const submission = submissionRevision;
      const next = select(maximumSse(), qualityFraction());
      const previousDesired = traversal?.desiredTileIds;
      if (
        previousDesired?.length !== next.desiredTileIds.length ||
        next.desiredTileIds.some((id, i) => id !== previousDesired[i])
      )
        for (const tile of demand.values()) tile.blocked = undefined;
      traversal = next;
      const requested = next.requestedTileIds.filter(
        (id) => next.tileById.get(id)?.contentUrl !== undefined,
      );
      const nextRequested = new Set(requested);
      const published = presentedCoverage()?.held;
      let refining: Set<string> | undefined;
      for (const id of demand.keys()) {
        if (nextRequested.has(id)) continue;
        refining ??= new Set(next.desiredTileIds.flatMap(ancestorIds));
        if (published?.has(id) && !refining.has(id)) continue;
        cancelTile(id);
        if (!next.drawnTileIds.includes(id)) retireTile(id);
        demand.delete(id);
      }
      for (const id of nextRequested) {
        if (!demand.has(id)) demand.set(id, {});
        if (tileState(id) === "absent") restoreTile(id);
      }
      setQueueSelection(
        requested.filter((id) => {
          const state = tileState(id);
          if (
            state === "submitted" ||
            (state === "queued" && !decoded.has(id)) ||
            unavailable.has(id)
          )
            return false;
          if (decoded.has(id)) return true;
          let missingAncestors = 0;
          for (const ancestor of ancestorIds(id)) {
            if (!nextRequested.has(ancestor)) continue;
            const r = readiness(ancestor);
            if (r === "submitted" || r === "failed") continue;
            if (++missingAncestors > 1) return false;
          }
          return true;
        }),
      );
      const admissionOrder =
        resolvedId && nextRequested.has(resolvedId)
          ? [resolvedId, ...requested.filter((id) => id !== resolvedId)]
          : requested;
      for (const id of admissionOrder) {
        if (tileState(id) !== "absent") continue;
        if (!decoded.has(id) || unavailable.has(id)) continue;
        touchDecoded(id);
        const groupOutcome = trySubmitDesiredGroup(id);
        if (groupOutcome && groupOutcome !== "failed") {
          if (refreshAgain) break;
          continue;
        }
        let previous = demand.get(id)?.blocked;
        if (!previous?.group && previous?.replacement !== null) {
          const replacements = replacementsForAdmission(id);
          const replacement = replacements.join(",");
          if (previous?.replacement !== replacement) {
            const outcome = submitTile(id, replacements);
            recordSubmission([id], replacement, outcome);
            if (outcome !== "blocked") continue;
            previous = demand.get(id)?.blocked;
          }
        }
        if (!previous) continue;
        if (
          coveredSoonByDesiredDescendants(id) ||
          waitingForSiblingBeforeReplacement(id)
        )
          continue;
        if (id === rootId || bytesOf(id) > ceiling) omitRepresentation(id);
        else blockGroupUnder(id);
        if (refreshAgain) break;
      }
      const unchanged = !refreshAgain && submission === submissionRevision;
      updateDrawSet(unchanged ? next : undefined);
    } finally {
      refreshing = false;
      if (refreshAgain) {
        refreshAgain = false;
        refreshSelection();
      }
    }
  };

  const onAdmitted = (id: string): void => {
    const tile = demand.get(id);
    if (!tile) {
      retireTile(id);
      return;
    }
    tile.blocked = undefined;
    refreshSelection();
  };

  const finishUploads = (): void => {
    const due = [...pending.values()].filter((e) => e.readyFrame <= frame);
    const notify: string[] = [];
    const finishedGroups = new Set<Pending[]>();
    for (const entry of due) {
      if (entry.cancelled || pending.get(entry.id) !== entry) continue;
      if (entry.group) {
        if (finishedGroups.has(entry.group)) continue;
        if (entry.group.some((m) => m.readyFrame > frame || m.cancelled))
          continue;
        finishedGroups.add(entry.group);
        // The group publishes together and destroys what it replaces.
        if (!splat)
          for (const id of entry.group.at(-1)!.replacementIds) withdraw(id);
        for (const m of entry.group) {
          dropPending(m);
          admit(m.id);
          notify.push(m.id);
        }
      } else {
        dropPending(entry);
        admit(entry.id);
        notify.push(entry.id);
      }
    }
    for (const id of notify) onAdmitted(id);
  };

  const advancePublication = (): void => {
    if (!splat) return;
    if (publishing && publishing.done <= frame) {
      presented = new Set(publishing.ids);
      publishing = null;
      refreshSelection();
    }
    const same =
      drawnSet.size === presented.size &&
      [...drawnSet].every((id) => presented.has(id));
    if (!publishing && !same)
      publishing = {
        ids: new Set(drawnSet),
        done: frame + splat.publishFrames,
      };
  };

  const applyMemory = (): void => {
    trimPool();
    if (pending.size === 0 && reserved() > ceiling) {
      if (!memoryConstrained) {
        memoryConstrained = true;
        constrainedSignature = unconstrainedSignature();
        refreshSelection();
      }
    } else if (memoryConstrained && reserved() <= ceiling) {
      memoryConstrained = false;
      if (!blockedGroupAncestors.size) constrainedSignature = null;
      retryIfDesiredSelectionChanged();
      refreshSelection();
    }
  };

  return {
    name: options.name ?? "current",
    delivered(id, at) {
      frame = at;
      if (!selectionSet.has(id)) return;
      const size = bytesOf(id);
      if (size <= decodedCap && !decoded.has(id)) {
        decoded.set(id, size);
        decodedBytes += size;
        enforceDecodedCache();
      }
      if (!refreshing) refreshSelection(id);
    },
    step(next, at, nextQuality) {
      frame = at;
      finishUploads();
      applyMemory();
      const cameraChanged = !camera || !sameSelectionCamera(camera, next);
      if (cameraChanged || nextQuality !== quality) {
        camera = next;
        quality = nextQuality;
        retryIfDesiredSelectionChanged();
        refreshSelection();
      }
      advancePublication();
    },
    drawn: () => (splat ? held() : drawnSet),
    requests: () => selection.filter((id) => !decoded.has(id)),
    counters() {
      const resident = new Set([
        ...submitted.keys(),
        ...pending.keys(),
        ...pooled.keys(),
        ...decoded.keys(),
      ]);
      let residentBytes = 0;
      for (const id of resident) residentBytes += bytesOf(id);
      return {
        passes,
        visits,
        residentBytes,
        gpuBytes: reserved(),
        decodedBytes,
      };
    },
  };
};
