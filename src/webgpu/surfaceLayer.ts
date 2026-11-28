import vtkActor from "@kitware/vtk.js/Rendering/Core/Actor";

import type { RenderLayer } from "../core/renderLayer";
import { cameraRelativeOffset, viewRotationMatrix } from "../core/sceneCamera";
import type {
  Submission,
  SubmissionScheduler,
} from "../core/submissionScheduler";
import { patchVertexCount, type SurfacePatch } from "../core/surfacePatch";
import {
  newSurfaceMapper,
  PATCH_RECORD_BYTES,
  type SurfaceDrawState,
} from "./surfaceMapper";

type Rgba = readonly [number, number, number, number];

export type SurfaceEntry = {
  /** Stable identity for residency; usually the tile key. */
  readonly id: string;
  /** Replace this immutable patch object to publish a new geometry revision. */
  readonly patch: SurfacePatch;
  readonly colorA: Rgba;
  readonly colorB: Rgba;
  /** Patch u below which `colorA` is used. */
  readonly split: number;
  /** Checker cells per side for orientation; 0 for none. */
  readonly checks: number;
};

export type SurfaceLayerOptions = {
  readonly renderer: {
    addActor(actor: unknown): void;
    removeActor(actor: unknown): void;
  };
  readonly device: () => GPUDevice | null;
  readonly submissions: SubmissionScheduler;
  readonly segments: number;
  /** Patch slots in the vertex pool. */
  readonly capacity: number;
  readonly capMode?: "stretch" | "flat";
  readonly capColor?: Rgba;
};

export type SurfaceLayer = RenderLayer & {
  setEntries(entries: readonly SurfaceEntry[]): void;
  /** Entries whose geometry is on the GPU and drawn. */
  drawnCount(): number;
};

type Resident = {
  slot: number;
  uploaded?: SurfacePatch;
  pending?: { patch: SurfacePatch; submission: Submission };
};

const POSITION_BYTES = 16;
const UV_BYTES = 8;

export const createSurfaceLayer = (
  options: SurfaceLayerOptions,
): SurfaceLayer => {
  const mapper = newSurfaceMapper();
  const actor = vtkActor.newInstance({ pickable: false, useBounds: false });
  actor.setMapper(mapper as never);
  options.renderer.addActor(actor);
  const vertices = patchVertexCount(options.segments);
  let buffers:
    | {
        device: GPUDevice;
        positions: GPUBuffer;
        uvs: GPUBuffer;
        patches: GPUBuffer;
      }
    | undefined;
  const residents = new Map<string, Resident>();
  const free = Array.from(
    { length: options.capacity },
    (_, i) => options.capacity - 1 - i,
  );
  let wanted: readonly SurfaceEntry[] = [];
  let drawn = 0;
  const records = new ArrayBuffer(options.capacity * PATCH_RECORD_BYTES);
  const floats = new Float32Array(records);
  const words = new Uint32Array(records);

  const release = () => {
    mapper.setDrawState(null);
    drawn = 0;
    buffers?.positions.destroy();
    buffers?.uvs.destroy();
    buffers?.patches.destroy();
    buffers = undefined;
    for (const resident of residents.values()) {
      resident.pending?.submission.cancel();
      resident.pending = undefined;
      resident.uploaded = undefined;
    }
  };

  const ensureBuffers = (device: GPUDevice) => {
    if (buffers?.device === device) return buffers;
    release();
    const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    buffers = {
      device,
      positions: device.createBuffer({
        label: "surface positions",
        size: options.capacity * vertices * POSITION_BYTES,
        usage,
      }),
      uvs: device.createBuffer({
        label: "surface uvs",
        size: options.capacity * vertices * UV_BYTES,
        usage,
      }),
      patches: device.createBuffer({
        label: "surface patches",
        size: records.byteLength,
        usage,
      }),
    };
    return buffers;
  };

  const updateGeometry = (resident: Resident, patch: SurfacePatch) => {
    if (resident.pending?.patch === patch) return;
    resident.pending?.submission.cancel();
    resident.pending = undefined;
    if (resident.uploaded === patch) return;
    const submission = options.submissions.enqueue({
      bytes: vertices * (POSITION_BYTES + UV_BYTES),
      run: () => {
        resident.pending = undefined;
        if (!buffers) return;
        const { device, positions, uvs } = buffers;
        const { offsets, uvs: uv } = patch;
        device.queue.writeBuffer(
          positions,
          resident.slot * vertices * POSITION_BYTES,
          offsets,
        );
        device.queue.writeBuffer(uvs, resident.slot * vertices * UV_BYTES, uv);
        resident.uploaded = patch;
      },
    });
    resident.pending = { patch, submission };
  };

  return {
    pass: "ground",
    setEntries(entries) {
      wanted = entries;
    },
    drawnCount: () => drawn,
    prepare() {
      const device = options.device();
      if (!device) return;
      ensureBuffers(device);
      const ids = new Set(wanted.map((entry) => entry.id));
      for (const [id, resident] of residents) {
        if (ids.has(id)) continue;
        resident.pending?.submission.cancel();
        residents.delete(id);
        free.push(resident.slot);
      }
      for (const entry of wanted) {
        let resident = residents.get(entry.id);
        if (!resident) {
          const slot = free.pop();
          if (slot === undefined) continue;
          resident = { slot };
          residents.set(entry.id, resident);
        }
        updateGeometry(resident, entry.patch);
      }
    },
    commit({ camera }) {
      if (!buffers) return;
      let count = 0;
      for (const entry of wanted) {
        const resident = residents.get(entry.id);
        if (!resident?.uploaded) continue;
        const base = (count * PATCH_RECORD_BYTES) / 4;
        floats.set(
          cameraRelativeOffset(resident.uploaded.origin, camera.eye),
          base,
        );
        floats.set(entry.colorA, base + 4);
        floats.set(entry.colorB, base + 8);
        floats[base + 12] = entry.split;
        floats[base + 13] = entry.checks;
        words[base + 16] = resident.slot * vertices;
        count += 1;
      }
      buffers.device.queue.writeBuffer(
        buffers.patches,
        0,
        records,
        0,
        count * PATCH_RECORD_BYTES,
      );
      drawn = count;
      const state: SurfaceDrawState = {
        patches: buffers.patches,
        positions: buffers.positions,
        uvs: buffers.uvs,
        instanceCount: count,
        segments: options.segments,
        viewRotation: viewRotationMatrix(camera),
        capMode: options.capMode ?? "stretch",
        capColor: options.capColor ?? [0.85, 0.88, 0.92, 1],
      };
      mapper.setDrawState(state);
    },
    residentBytes: () =>
      buffers
        ? buffers.positions.size + buffers.uvs.size + buffers.patches.size
        : 0,
    releaseGraphicsResources: release,
    dispose() {
      release();
      options.renderer.removeActor(actor);
      actor.delete();
      mapper.delete();
    },
  };
};
