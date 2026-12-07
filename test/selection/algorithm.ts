/** The contract between the selection simulator and an algorithm under test. */

import type { SceneCamera } from "../../src/core/sceneCamera";
import type { SimTileset } from "./tilesets";

export type AlgorithmSetup = {
  readonly tileset: SimTileset;
  readonly errorTargetPx: number;
  /** Residency cap for drawable content. */
  readonly cacheBytes: number;
  /** Frames from decoded content to drawable content. */
  readonly uploadFrames: number;
};

export type AlgorithmCounters = {
  /** Selection passes, all callers included. */
  readonly passes: number;
  /** Tiles visited (or readiness queries for the current traversal). */
  readonly visits: number;
  /** Bytes holding content without a network refetch. */
  readonly residentBytes: number;
  readonly gpuBytes: number;
  readonly decodedBytes: number;
};

export type SimAlgorithm = {
  readonly name: string;
  /** The network finished fetching and decoding `id` at `frame`. */
  delivered(id: string, frame: number): void;
  /** Advance to `frame`: finish uploads, admit content, select. */
  step(camera: SceneCamera, frame: number, qualityFraction: number): void;
  drawn(): ReadonlySet<string>;
  /** Tiles needing network content now, most urgent first. */
  requests(): readonly string[];
  counters(): AlgorithmCounters;
};
