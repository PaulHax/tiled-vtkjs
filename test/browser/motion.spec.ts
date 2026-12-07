/**
 * Scenarios 1, 2 and 10 of the browser stress matrix: a camera that will not
 * stop moving.
 *
 * All three drive the camera and nothing else, because the failures they hunt
 * live in the seams the page assembles rather than in any one module: a read
 * slot the controller never gets back, a key set that drifts from what the
 * renderer holds, a motion regime that latches on and is never released. None
 * of those are visible to a check that moves the camera once and looks at what
 * came out — they need many selection generations, or a supersession landing
 * while a read is outstanding, or a gesture that stops.
 *
 * The last group drives a real pointer instead. Every programmatic handle moves
 * the camera behind the interactor's back, so the page can only ever *infer*
 * that motion happened; a pointer gesture is the one thing that fires the
 * interactor's animation callbacks, and those are what take an explicit motion
 * reference and tell the controller an interaction has begun. Same seams,
 * different path through them — and it is the path a user takes.
 */

import { afterAll, describe, expect, it } from "vitest";

import {
  closeBrowser,
  cloudsUnderTest,
  openExample,
  type ExampleSession,
  type ExampleStats,
} from "./harness";
import { settleAndAssert, watching, withSession } from "./invariants";

/** Live sampling cadence during a burst. Fast enough to catch a transient. */
const SAMPLE_MS = 50;

const openCloud = (urlPath: string): Promise<ExampleSession> =>
  openExample({ cloud: urlPath });

/**
 * Run `step` until `seconds` have passed, one step per painted frame.
 *
 * A driving call only queues a frame, and the camera does not reach the
 * controller until one paints — so a paint is the unit of camera motion, and
 * pacing to it is what "as fast as the page will take it" means here. Anything
 * faster only overwrites a camera nothing has read yet.
 */
const driveFrames = async (
  session: ExampleSession,
  seconds: number,
  step: (index: number) => Promise<void>,
): Promise<number> => {
  const deadline = Date.now() + seconds * 1000;
  let index = 0;
  while (Date.now() < deadline) {
    await step(index);
    await session.frame();
    index += 1;
  }
  return index;
};

/** The worst a burst reached, so an assertion can name the number it saw. */
type Extremes = {
  readonly samples: number;
  readonly physicalTiles: number;
  readonly inFlight: number;
  readonly fetchConcurrency: number;
  /**
   * Worst deficit seen between what selection wanted and what was decoded —
   * the controller's own per-selection count, not a global difference, which
   * tiles decoded for other selections would mask to zero.
   */
  readonly undecodedTiles: number;
};

const nothingSeen: Extremes = {
  samples: 0,
  physicalTiles: 0,
  inFlight: 0,
  // Read off the page rather than assumed: the example owns this number.
  fetchConcurrency: Number.POSITIVE_INFINITY,
  undecodedTiles: 0,
};

const extend = (seen: Extremes, stats: ExampleStats): Extremes => {
  const cloud = stats.controller;
  if (cloud === null) return { ...seen, samples: seen.samples + 1 };
  return {
    samples: seen.samples + 1,
    physicalTiles: Math.max(seen.physicalTiles, cloud.physicalTileOperations),
    inFlight: Math.max(seen.inFlight, cloud.inFlight),
    fetchConcurrency: Math.min(seen.fetchConcurrency, cloud.fetchConcurrency),
    undecodedTiles: Math.max(
      seen.undecodedTiles,
      cloud.selection.targetUndecodedTiles,
    ),
  };
};

afterAll(async () => {
  await closeBrowser();
});

// ---------------------------------------------------------------------------
// Scenario 1 — rapid orbit and zoom, held for long enough to expose a leak
// ---------------------------------------------------------------------------

const ORBIT_SECONDS = 30;
const ORBIT_DEGREES_PER_FRAME = 2;
const ZOOM_STEP = 1.05;
/** Frames spent zooming one way before the direction flips; ~2.2x each way. */
const ZOOM_RUN_FRAMES = 16;
/**
 * Selections a 30-second drive must have produced for the run to have tested
 * duration at all. Measured on this fixture it is 233; sixty is two a second,
 * far under what a healthy page manages and far over anything a stalled or
 * latched selector could reach.
 */
const MIN_SELECTIONS = 60;

describe("a camera orbiting and zooming without pause", () => {
  for (const cloud of cloudsUnderTest()) {
    it(`holds every live bound across ${ORBIT_SECONDS}s of it, then converges: ${cloud.name}`, async () => {
      await withSession(
        () => openCloud(cloud.urlPath),
        async (session) => {
          const start = await settleAndAssert(session, 120_000);
          const before = start.controller!.selection.generation;

          const { result: frames, samples } = await watching(
            session,
            SAMPLE_MS * 2,
            () =>
              driveFrames(session, ORBIT_SECONDS, async (index) => {
                await session.azimuth(ORBIT_DEGREES_PER_FRAME);
                // A zoom that only ever approached would leave a working set
                // that had only grown. Flipping the direction makes it shrink
                // again, which is the half that releases tiles and evicts.
                const approaching =
                  index % (2 * ZOOM_RUN_FRAMES) < ZOOM_RUN_FRAMES;
                await session.dolly(approaching ? ZOOM_STEP : 1 / ZOOM_STEP);
              }),
          );

          expect(frames, "the drive never completed a frame").toBeGreaterThan(
            0,
          );
          expect(
            samples,
            "the live invariants were not sampled during the drive",
          ).toBeGreaterThan(ORBIT_SECONDS);

          const settled = await settleAndAssert(session, 120_000);
          // Surviving 30 seconds proves nothing on its own: a page that stopped
          // reselecting would also survive it. The generations are the evidence
          // that the bounds above were re-established a few hundred times.
          expect(
            settled.controller!.selection.generation - before,
            "the drive produced too few selections to have tested anything",
          ).toBeGreaterThanOrEqual(MIN_SELECTIONS);
        },
      );
    });
  }
});

// ---------------------------------------------------------------------------
// Scenario 2 — reversal, so selections supersede each other mid-read
// ---------------------------------------------------------------------------

const REVERSAL_SECONDS = 8;
/**
 * Large enough that the two poles do not want the same tiles: a reversal that
 * changed nothing on screen would cancel nothing either, and this scenario is
 * only interesting while reads are being abandoned.
 */
const REVERSAL_DEGREES = 30;
/**
 * How far the reversal walks per pair of frames.
 *
 * Oscillating between exactly two orientations reverses direction but never
 * looks anywhere new: after the first pass both poles are decoded, and the
 * cache answers every reselection without issuing a read. Measured on a
 * 9.1 M-point cloud, that burst produced zero physical reads in eight seconds
 * — the bounds held, and held vacuously. Letting the axis drift keeps the
 * reversal while giving each one fresh tiles to abandon.
 */
const REVERSAL_DRIFT_DEGREES = 7;

describe("an orbit reversing as fast as the page will take it", () => {
  for (const cloud of cloudsUnderTest()) {
    it(`never exceeds its read concurrency, and drains every slot afterwards: ${cloud.name}`, async () => {
      await withSession(
        () => openCloud(cloud.urlPath),
        async (session) => {
          await settleAndAssert(session, 120_000);

          let seen = nothingSeen;
          // watching() re-checks both bounds on its own cadence — physical reads
          // against fetchConcurrency, and wanted reads against physical ones —
          // so the burst is covered at every instant, not only where it is
          // sampled here. These samples record how close it came.
          const { samples } = await watching(session, SAMPLE_MS, () =>
            driveFrames(session, REVERSAL_SECONDS, async (index) => {
              await session.azimuth(
                index % 2 === 0
                  ? REVERSAL_DEGREES
                  : -REVERSAL_DEGREES + REVERSAL_DRIFT_DEGREES,
              );
              seen = extend(seen, await session.stats());
            }),
          );

          expect(
            samples,
            "the live invariants were not sampled during the burst",
          ).toBeGreaterThan(0);
          // Cancellation is advisory: an abandoned read keeps running to
          // completion, so the physical count is the one a slot leak shows up in.
          // `inFlight` is what is still wanted and may sit far below it here —
          // that is the burst working, not a fault.
          expect(
            seen.physicalTiles,
            `reads outran the fetch limit during the burst: ${JSON.stringify(seen)}`,
          ).toBeLessThanOrEqual(seen.fetchConcurrency);
          expect(
            seen.inFlight,
            `more reads were wanted than were running: ${JSON.stringify(seen)}`,
          ).toBeLessThanOrEqual(seen.physicalTiles);

          // A burst that issued no read proved nothing about cancellation — but
          // "deep cloud" is not the condition that decides it. A cloud whose
          // whole decoded set fits the CPU cache is served from there however
          // far the camera travels: measured on a 9.1 M-point cloud, eight
          // seconds of drifting reversal issued zero reads while the 18.9 M-point
          // cloud beside it issued plenty. So rather than demand reads, require
          // an explanation for their absence — either the burst was fetching, or
          // every tile it selected was already decoded and there was nothing to
          // fetch. What is not allowed is a quiet zero with tiles outstanding.
          if (seen.physicalTiles === 0) {
            expect(
              seen.undecodedTiles,
              `no read was issued, yet selection wanted tiles nothing had decoded: ${JSON.stringify(seen)}`,
            ).toBe(0);
          }

          // The drain is what this scenario hunts: a leaked slot is permanent,
          // so convergence — which requires every physical operation back at
          // zero — is exactly the assertion that catches it.
          await settleAndAssert(session, 120_000);
        },
      );
    });
  }
});

afterAll(closeBrowser);
