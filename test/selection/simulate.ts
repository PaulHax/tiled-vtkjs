/**
 * Deterministic frame-stepped simulation of streaming selection: a seeded
 * network with bounded concurrency, per-tile latency proportional to bytes,
 * jittered completion order, immediate abort of unwanted fetches, and the
 * metrics that compare algorithms on the drawn set they produce.
 */

import type { SceneCamera } from "../../src/core/sceneCamera";
import { prepareSelectionCamera } from "../../src/core/selectionCamera";
import type { StreamNode } from "../../src/core/stream/selectionEngine";
import {
  volumeCorners,
  volumeDistance,
  volumeInFrustum,
} from "../../src/core/stream/tileVolume";
import type { TilesetTile } from "../../src/tiles3d/tilesetSource";
import { createTilesetTraversal } from "./baselineTraversal";
import { createTilesetTreeBuilder } from "../../src/tiles3d/selection/tilesetTree";
import type { SimAlgorithm } from "./algorithm";
import type { CameraPath } from "./paths";
import { createRandom, hashString } from "./prng";
import type { SimTileset } from "./tilesets";

export type NetworkModel = {
  readonly concurrency: number;
  /** Fixed request cost in milliseconds. */
  readonly baseMs: number;
  /** Per-request throughput in bytes per second. */
  readonly bytesPerSecond: number;
  /** Log-normal sigma of the latency multiplier. */
  readonly jitter: number;
};

export const DEFAULT_NETWORK: NetworkModel = {
  concurrency: 8,
  baseMs: 40,
  bytesPerSecond: 1.5e6,
  jitter: 0.5,
};

const FRAME_MS = 1000 / 60;

/** Per-frame geometry shared by every algorithm run on one path. */
export type PathGeometry = {
  readonly ideal: readonly (readonly string[])[];
  readonly idealSet: readonly ReadonlySet<string>[];
  /** Footprint weight of each ideal tile, normalized to sum 1 per frame. */
  readonly weight: readonly ReadonlyMap<string, number>[];
  inFrustum(frame: number, id: string): boolean;
  sse(frame: number, id: string): number;
};

export const nodeIndex = (tileset: SimTileset) => {
  const tree = createTilesetTreeBuilder()({
    root: tileset.root,
    modelMatrix: tileset.modelMatrix,
  });
  const nodes = new Map<string, StreamNode>();
  const walk = (node: StreamNode) => {
    nodes.set(node.key, node);
    for (const child of node.children ?? []) walk(child);
  };
  walk(tree.root);
  return nodes;
};

const footprint = (
  camera: SceneCamera,
  node: StreamNode,
  corners: Float64Array,
): number => {
  volumeCorners(node.volume, corners);
  const { eye, forward, up } = camera;
  const right = [
    forward[1] * up[2] - forward[2] * up[1],
    forward[2] * up[0] - forward[0] * up[2],
    forward[0] * up[1] - forward[1] * up[0],
  ];
  const { fx, fy, cx, cy } = camera.projection;
  const [width, height] = camera.viewportCssPx;
  const near = camera.near;
  const view = (i: number) => {
    const x = corners[i * 3]! - eye[0],
      y = corners[i * 3 + 1]! - eye[1],
      z = corners[i * 3 + 2]! - eye[2];
    return [
      x * right[0]! + y * right[1]! + z * right[2]!,
      x * up[0] + y * up[1] + z * up[2],
      x * forward[0] + y * forward[1] + z * forward[2],
    ] as const;
  };
  const points = Array.from({ length: 8 }, (_, i) => view(i));
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity;
  const addPoint = (p: readonly [number, number, number]) => {
    const sx = cx + (fx * p[0]) / p[2];
    const sy = cy - (fy * p[1]) / p[2];
    minX = Math.min(minX, sx);
    maxX = Math.max(maxX, sx);
    minY = Math.min(minY, sy);
    maxY = Math.max(maxY, sy);
  };
  for (const p of points) if (p[2] >= near) addPoint(p);
  // Clip box edges against the near plane.
  for (let a = 0; a < 8; a += 1)
    for (const bit of [1, 2, 4]) {
      const b = a | bit;
      if (b === a) continue;
      const pa = points[a]!,
        pb = points[b]!;
      if (pa[2] >= near === pb[2] >= near) continue;
      const t = (near - pa[2]) / (pb[2] - pa[2]);
      addPoint([
        pa[0] + t * (pb[0] - pa[0]),
        pa[1] + t * (pb[1] - pa[1]),
        near,
      ]);
    }
  if (minX === Infinity) return 0;
  const w = Math.max(0, Math.min(maxX, width) - Math.max(minX, 0));
  const h = Math.max(0, Math.min(maxY, height) - Math.max(minY, 0));
  return w * h;
};

/** Ideal cut per frame, with every tile drawable. */
export const pathGeometry = (
  tileset: SimTileset,
  path: CameraPath,
  errorTargetPx: number,
  drawableCut?: (camera: SceneCamera, frame: number) => readonly string[],
): PathGeometry => {
  const nodes = nodeIndex(tileset);
  const traverse = createTilesetTraversal();
  const ideal: string[][] = [];
  const idealSet: Set<string>[] = [];
  const weight: Map<string, number>[] = [];
  const views = path.cameras.map((camera) => prepareSelectionCamera(camera));
  const corners = new Float64Array(24);
  let previous: SceneCamera | null = null;
  for (let frame = 0; frame < path.cameras.length; frame += 1) {
    const camera = path.cameras[frame]!;
    if (previous && camera === previous) {
      ideal.push(ideal.at(-1)!);
      idealSet.push(idealSet.at(-1)!);
      weight.push(weight.at(-1)!);
      continue;
    }
    previous = camera;
    const cut =
      drawableCut?.(camera, frame) ??
      traverse({
        root: tileset.traversalRoot,
        camera,
        maximumScreenSpaceErrorPx: errorTargetPx,
        modelMatrix: tileset.modelMatrix,
        readiness: () => "submitted",
        subtrees: tileset.subtrees,
      }).desiredTileIds;
    const areas = cut.map((id) => footprint(camera, nodes.get(id)!, corners));
    const total = areas.reduce((a, b) => a + b, 0) || 1;
    ideal.push([...cut]);
    idealSet.push(new Set(cut));
    weight.push(new Map(cut.map((id, i) => [id, areas[i]! / total])));
  }
  const memo = <T>(compute: (frame: number, id: string) => T) => {
    let frameOf = -1;
    let cache = new Map<string, T>();
    return (frame: number, id: string): T => {
      if (frame !== frameOf) {
        frameOf = frame;
        cache = new Map();
      }
      let value = cache.get(id);
      if (value === undefined) {
        value = compute(frame, id);
        cache.set(id, value);
      }
      return value;
    };
  };
  return {
    ideal,
    idealSet,
    weight,
    inFrustum: memo((frame, id) =>
      volumeInFrustum(nodes.get(id)!.volume, views[frame]!.planes),
    ),
    sse: memo((frame, id) => {
      const node = nodes.get(id)!;
      const view = views[frame]!;
      return view.screenSpaceError(
        node.geometricError,
        volumeDistance(node.volume, view.position as [number, number, number]),
      );
    }),
  };
};

export type RunMetrics = {
  readonly algorithm: string;
  readonly path: string;
  readonly frames: number;
  /** Tiles drawn last frame, still needed, now replaced by coarser or nothing. */
  readonly regressionEvents: number;
  readonly regressionFrames: number;
  /** Ideal tiles covered last frame and uncovered now. */
  readonly holeEvents: number;
  /** Summed footprint fraction of those tiles. */
  readonly holeArea: number;
  /** Summed per-frame uncovered footprint fraction, after motion start. */
  readonly uncoveredIntegral: number;
  /** Summed per-frame area-weighted (drawn error / target, >= 1) - 1. */
  readonly deficitIntegral: number;
  /** Frames from the camera stop until the drawn set contains the ideal cut. */
  readonly framesToIdeal: number | null;
  readonly framesToCovered: number | null;
  /** From the cold start of the settle phase. */
  readonly coldFramesToCovered: number | null;
  readonly coldFramesToIdeal: number | null;
  readonly requestsStarted: number;
  readonly requestsAborted: number;
  readonly bytesFetched: number;
  readonly reloads: number;
  readonly peakResidentBytes: number;
  readonly peakGpuBytes: number;
  readonly passesPerFrameMean: number;
  readonly passesPerFrameMax: number;
  readonly visitsPerPass: number;
  /** Largest drop of the drawn set's deepest level within one frame. */
  readonly maxDepthDrop: number;
  /** Frames during motion and after in which only the root was drawn. */
  readonly rootOnlyFrames: number;
};

export type FrameTrace = {
  readonly frame: number;
  readonly deficit: number;
  readonly exact: boolean;
  readonly uncovered: number;
  readonly held: readonly { readonly tile: string; readonly deficit: number }[];
  readonly queued: readonly string[];
  readonly started: readonly string[];
  readonly completed: readonly string[];
  readonly active: readonly { readonly tile: string; readonly done: number }[];
};

export type RegressionTrace = {
  readonly frame: number;
  readonly tile: string;
  readonly replacement: string | null;
  readonly replacementSse: number | null;
};

export type SimulationInput = {
  readonly tileset: SimTileset;
  readonly path: CameraPath;
  readonly geometry: PathGeometry;
  readonly algorithm: SimAlgorithm;
  readonly errorTargetPx: number;
  readonly seed: number;
  readonly network?: NetworkModel;
  readonly quality?: readonly number[];
  readonly unwantedGraceFrames?: number;
  /** Per-frame hook, for tests that inspect the drawn set. */
  readonly onFrame?: (frame: number, drawn: ReadonlySet<string>) => void;
  readonly trace?: (sample: FrameTrace) => void;
  readonly onRegression?: (event: RegressionTrace) => void;
};

const depthOfId = (id: string) => id.split("/").length - 1;

export const simulate = (input: SimulationInput): RunMetrics => {
  const { tileset, path, geometry, algorithm, errorTargetPx, seed } = input;
  const network = input.network ?? DEFAULT_NETWORK;
  const parentOf = (id: string): TilesetTile | undefined =>
    tileset.parentOf.get(id);
  const tile = (id: string) => tileset.tileById.get(id)!;

  const inFlight = new Map<string, number>();
  const attempts = new Map<string, number>();
  const unwantedSince = new Map<string, number>();
  const everLoaded = new Set<string>();
  let started = 0,
    aborted = 0,
    bytesFetched = 0,
    reloads = 0;
  let peakResident = 0,
    peakGpu = 0;
  let passesBefore = 0,
    visitsBefore = 0,
    passFrames = 0,
    passMax = 0;

  let regressionEvents = 0,
    regressionFrames = 0,
    holeEvents = 0,
    holeArea = 0,
    uncoveredIntegral = 0,
    deficitIntegral = 0,
    maxDepthDrop = 0,
    rootOnlyFrames = 0;
  let framesToIdeal: number | null = null;
  let framesToCovered: number | null = null;
  let coldFramesToCovered: number | null = null;
  let coldFramesToIdeal: number | null = null;
  let previousDrawn: ReadonlySet<string> = new Set();
  let previousDepth = 0;

  const drawnAncestor = (id: string, drawn: ReadonlySet<string>) => {
    for (let p = parentOf(id); p; p = parentOf(p.id))
      if (drawn.has(p.id)) return p.id;
    return null;
  };
  const coveredBelow = (
    frame: number,
    id: string,
    drawn: ReadonlySet<string>,
  ): boolean => {
    const children = tile(id).children;
    if (children.length === 0) return false;
    for (const child of children) {
      if (!geometry.inFrustum(frame, child.id) || drawn.has(child.id)) continue;
      if (child.contentUrl === undefined && child.children.length === 0)
        continue;
      if (!coveredBelow(frame, child.id, drawn)) return false;
    }
    return true;
  };
  /** Ratio of drawn to target error over an ideal tile, or null if bare. */
  const coverage = (
    frame: number,
    id: string,
    drawn: ReadonlySet<string>,
  ): number | null => {
    if (drawn.has(id)) return 1;
    const ancestor = drawnAncestor(id, drawn);
    if (ancestor)
      return Math.max(1, geometry.sse(frame, ancestor) / errorTargetPx);
    return coveredBelow(frame, id, drawn) ? 1 : null;
  };

  const latencyFrames = (id: string, attempt: number) => {
    const random = createRandom(hashString(`${id}#${attempt}`, seed));
    const bytes = tileset.bytes.get(id) ?? 0;
    const ms =
      (network.baseMs + (bytes / network.bytesPerSecond) * 1000) *
      random.logNormal(network.jitter);
    return Math.max(1, Math.ceil(ms / FRAME_MS));
  };

  for (let frame = 0; frame < path.cameras.length; frame += 1) {
    const due = [...inFlight]
      .filter(([, done]) => done <= frame)
      .sort(
        ([a, da], [b, db]) =>
          da - db || hashString(a, seed) - hashString(b, seed),
      );
    for (const [id] of due) {
      inFlight.delete(id);
      unwantedSince.delete(id);
      everLoaded.add(id);
      bytesFetched += tileset.bytes.get(id) ?? 0;
      algorithm.delivered(id, frame);
    }
    algorithm.step(path.cameras[frame]!, frame, input.quality?.[frame] ?? 1);
    const drawn = algorithm.drawn();
    input.onFrame?.(frame, drawn);

    const counters = algorithm.counters();
    peakResident = Math.max(peakResident, counters.residentBytes);
    peakGpu = Math.max(peakGpu, counters.gpuBytes);
    const passes = counters.passes - passesBefore;
    if (frame >= path.motionStart) {
      passFrames += passes;
      passMax = Math.max(passMax, passes);
    }
    passesBefore = counters.passes;

    // Metrics.
    const ideal = geometry.ideal[frame]!;
    const weights = geometry.weight[frame]!;
    const held = input.trace ? new Map<string, number>() : undefined;
    let exact = true,
      bare = 0,
      deficit = 0;
    for (const id of ideal) {
      if (!drawn.has(id)) exact = false;
      const ratio = coverage(frame, id, drawn);
      const w = weights.get(id)!;
      if (ratio === null) {
        bare += w;
        if (frame > 0 && coverage(frame, id, previousDrawn) !== null) {
          holeEvents += 1;
          holeArea += w;
        }
      } else {
        const contribution = w * (ratio - 1);
        deficit += contribution;
        if (held && contribution > 0) {
          const ancestor = drawnAncestor(id, drawn);
          if (ancestor)
            held.set(ancestor, (held.get(ancestor) ?? 0) + contribution);
        }
      }
    }
    let regressions = 0;
    const target = geometry.idealSet[frame]!;
    for (const id of previousDrawn) {
      if (drawn.has(id) || !geometry.inFrustum(frame, id)) continue;
      const ancestor = drawnAncestor(id, drawn);
      // A coarser stand-in that meets the target is a correct merge; one
      // that misses it, or no cover at all, is a regression.
      const replacementSse = ancestor ? geometry.sse(frame, ancestor) : null;
      if (
        replacementSse === null
          ? coveredBelow(frame, id, drawn)
          : replacementSse <= errorTargetPx ||
            (ancestor !== null &&
              (target.has(ancestor) ||
                drawnAncestor(ancestor, target) !== null))
      )
        continue;
      regressions += 1;
      if (frame >= path.motionStart)
        input.onRegression?.({
          frame,
          tile: id,
          replacement: ancestor ?? null,
          replacementSse,
        });
    }
    let depth = 0;
    for (const id of drawn) depth = Math.max(depth, depthOfId(id));
    if (frame >= path.motionStart) {
      regressionEvents += regressions;
      if (regressions) regressionFrames += 1;
      uncoveredIntegral += bare;
      deficitIntegral += deficit;
      if (drawn.size > 0)
        maxDepthDrop = Math.max(maxDepthDrop, previousDepth - depth);
      if (drawn.size === 1 && drawn.has(tileset.root.id) && ideal.length > 1)
        rootOnlyFrames += 1;
    }
    if (coldFramesToCovered === null && bare === 0 && ideal.length > 0)
      coldFramesToCovered = frame;
    if (coldFramesToIdeal === null && exact) coldFramesToIdeal = frame;
    if (frame >= path.motionEnd) {
      if (framesToCovered === null && bare === 0)
        framesToCovered = frame - path.motionEnd;
      if (framesToIdeal === null && exact)
        framesToIdeal = frame - path.motionEnd;
    } else if (frame >= path.motionStart) {
      framesToIdeal = null;
      framesToCovered = null;
    }
    previousDrawn = new Set(drawn);
    previousDepth = depth;

    // Requests.
    const wanted = algorithm.requests();
    const wantedSet = new Set(wanted);
    for (const id of inFlight.keys()) {
      if (wantedSet.has(id)) {
        unwantedSince.delete(id);
        continue;
      }
      const since = unwantedSince.get(id) ?? frame;
      if (frame - since < (input.unwantedGraceFrames ?? 0)) {
        unwantedSince.set(id, since);
        continue;
      }
      inFlight.delete(id);
      unwantedSince.delete(id);
      aborted += 1;
    }
    const startedThisFrame = input.trace ? ([] as string[]) : undefined;
    for (const id of wanted) {
      if (inFlight.size >= network.concurrency) break;
      if (inFlight.has(id)) continue;
      const attempt = (attempts.get(id) ?? 0) + 1;
      attempts.set(id, attempt);
      inFlight.set(id, frame + latencyFrames(id, attempt));
      started += 1;
      startedThisFrame?.push(id);
      if (everLoaded.has(id)) reloads += 1;
    }
    if (input.trace) {
      input.trace({
        frame,
        deficit,
        exact,
        uncovered: bare,
        held: [...held!]
          .map(([tile, deficit]) => ({ tile, deficit }))
          .sort((a, b) => b.deficit - a.deficit),
        queued: wanted.filter((id) => !inFlight.has(id)),
        started: startedThisFrame!,
        completed: due.map(([id]) => id),
        active: [...inFlight].map(([tile, done]) => ({ tile, done })),
      });
    }
  }
  const counters = algorithm.counters();
  const motionFrames = path.cameras.length - path.motionStart;
  return {
    algorithm: algorithm.name,
    path: path.name,
    frames: path.cameras.length,
    regressionEvents,
    regressionFrames,
    holeEvents,
    holeArea,
    uncoveredIntegral,
    deficitIntegral,
    framesToIdeal,
    framesToCovered,
    coldFramesToCovered,
    coldFramesToIdeal,
    requestsStarted: started,
    requestsAborted: aborted,
    bytesFetched,
    reloads,
    peakResidentBytes: peakResident,
    peakGpuBytes: peakGpu,
    passesPerFrameMean: passFrames / motionFrames,
    passesPerFrameMax: passMax,
    visitsPerPass:
      (counters.visits - visitsBefore) / Math.max(1, counters.passes),
    maxDepthDrop,
    rootOnlyFrames,
  };
};
