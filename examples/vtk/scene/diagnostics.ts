/**
 * The streamed-scene diagnostics panel.
 *
 * It shows the numbers that were invisible when the mixed-view defects
 * happened: what share of the view each member claims, what quality the
 * governor gave it back, whether a member has decided its budget is
 * irreducible, and what is queued for submission behind the frame you are
 * looking at. In a two-member scene those columns side by side are the demo.
 */

import type { StreamedSceneCoordinatorStats } from "../../../src";
import type { PagedPointStats } from "../../../src/points/webgpu/pointScene";
import type { PagedTilesetStats } from "../../../src/tiles3d/webgpu/tilesetPages";

export type MemberStats = PagedTilesetStats | PagedPointStats;

export type MemberRow = {
  /** Must match the id the member was registered under. */
  readonly id: string;
  readonly label: string;
  readonly stats: MemberStats;
};

export type DiagnosticsInput = {
  readonly coordinator: StreamedSceneCoordinatorStats;
  readonly rows: readonly MemberRow[];
  readonly basemap?: {
    readonly residentBytes: number;
    readonly drawnPatches: number;
  };
  readonly frameMs: number;
  readonly rendererName: string;
  readonly textureFormat: string;
};

const megabytes = (bytes: number): string =>
  `${(bytes / 1048576).toFixed(1)} MB`;
const count = new Intl.NumberFormat("en-US").format;

type Field = readonly [label: string, value: string];

const datasetFields = (stats: MemberStats): Field[] =>
  stats.kind === "tiles3d"
    ? [
        ["source", stats.sourceState],
        [
          "screen-space error",
          stats.maximumScreenSpaceErrorPx.toFixed(1) + " px",
        ],
        ["selected tiles", count(stats.selectedTiles)],
        ["drawn tiles", count(stats.renderer.drawnTiles)],
        ["drawn triangles", count(stats.renderer.drawnTriangles)],
        ["drawn splats", count(stats.renderer.drawnSplats)],
        ["GPU resources", megabytes(stats.renderer.residentBytes)],
        ["operations pending", count(stats.pending)],
        ["errors", stats.lastError ?? "none"],
      ]
    : [
        [
          "scene point budget",
          stats.memoryLimited
            ? count(stats.pointBudget) +
              " (memory limited, requested " +
              count(stats.requestedPointBudget) +
              ")"
            : count(stats.pointBudget),
        ],
        ["drawn points", count(stats.renderer.drawnPoints)],
        ["drawn tiles", count(stats.renderer.drawnTileIds.length)],
        ["point GPU resources", megabytes(stats.residentBytes)],
        ["operations pending", count(stats.loadPending)],
      ];

const fieldsHtml = (fields: readonly Field[]): string =>
  `<dl>${fields
    .map(
      ([label, value]) =>
        `<dt>${escape(label)}</dt><dd title="${escape(value)}">${escape(value)}</dd>`,
    )
    .join("")}</dl>`;

const escape = (value: string): string =>
  value.replace(/[<&>"]/g, (character) => {
    if (character === "<") return "&lt;";
    if (character === ">") return "&gt;";
    if (character === '"') return "&quot;";
    return "&amp;";
  });

const lastMarkup = new WeakMap<HTMLElement, string>();
const setMarkup = (element: HTMLElement, markup: string) => {
  if (lastMarkup.get(element) === markup) return;
  lastMarkup.set(element, markup);
  element.innerHTML = markup;
};

export const renderDiagnostics = (
  container: HTMLElement,
  input: DiagnosticsInput,
  memberContainers: Readonly<Record<string, HTMLElement>>,
): void => {
  const { coordinator } = input;
  for (const row of input.rows) {
    const fields = datasetFields(row.stats);
    const memberContainer = memberContainers[row.id];
    if (memberContainer) {
      setMarkup(memberContainer, `<h3>Streaming</h3>${fieldsHtml(fields)}`);
    }
  }

  setMarkup(
    container,
    `
    <section class="view">
      <h2>View</h2>
      ${fieldsHtml([
        ["render work", `${input.frameMs.toFixed(1)} ms`],
        ["camera", coordinator.motion.moving ? "moving" : "settled"],
        ...(input.basemap
          ? ([
              ["basemap patches", count(input.basemap.drawnPatches)],
              ["basemap GPU", megabytes(input.basemap.residentBytes)],
            ] as Field[])
          : []),
        ["texture format", input.textureFormat],
        ["renderer", input.rendererName],
      ])}
    </section>`,
  );
};
