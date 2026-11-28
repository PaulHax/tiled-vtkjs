import vtkActor from "@kitware/vtk.js/Rendering/Core/Actor";

import type { MemoryPool } from "../core/memoryPool";
import { resourcePolicyError, type MemoryLease } from "../core/memoryResources";
import type { FrameContext, RenderLayer } from "../core/renderLayer";
import { pickSurface, type SurfaceHit } from "../core/surfacePicking";
import { cameraRelativeOffset, viewRotationMatrix } from "../core/sceneCamera";
import type {
  Submission,
  SubmissionScheduler,
} from "../core/submissionScheduler";
import { patchVertexCount, type SurfacePatch } from "../core/surfacePatch";
import { tileKey } from "../core/webMercator";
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
  readonly memory: MemoryPool;
  readonly segments: number;
  /** Patch slots in the vertex pool. */
  readonly capacity: number;
  readonly capMode?: "stretch" | "flat";
  readonly capColor?: Rgba;
};

export type SurfaceLayer = RenderLayer & {
  setEntries(entries: readonly SurfaceEntry[]): void;
  capacityBytes(): number;
  presentedFrame(): SurfacePresentation | null;
  pick(cssX: number, cssY: number): SurfaceHit | undefined;
};

export type SurfacePresentation = FrameContext & {
  /** Exact entries and geometry revisions submitted with this frame's camera. */
  readonly entries: readonly SurfaceEntry[];
};

type Resident = {
  slot: number;
  uploaded?: SurfacePatch;
  pending?: { patch: SurfacePatch; submission: Submission };
};

type Refinement = {
  parent: SurfaceEntry;
  children: SurfaceEntry[];
};

/** Group incoming descendants under the parents they replace on screen. */
const refinementsOf = (
  presented: readonly SurfaceEntry[],
  wanted: readonly SurfaceEntry[],
  wantedIds: ReadonlySet<string>,
): Map<string, Refinement> => {
  const parents = new Map(
    presented
      .filter((entry) => !wantedIds.has(entry.id))
      .map((entry) => [tileKey(entry.patch.tile), entry] as const),
  );
  const groups = new Map<string, Refinement>();
  if (!parents.size) return groups;
  for (const child of wanted) {
    let { x, y, z } = child.patch.tile;
    while (z > 0) {
      x = Math.floor(x / 2);
      y = Math.floor(y / 2);
      z -= 1;
      const parent = parents.get(tileKey({ x, y, z }));
      if (!parent) continue;
      const group = groups.get(parent.id);
      if (group) group.children.push(child);
      else groups.set(parent.id, { parent, children: [child] });
      break;
    }
  }
  return groups;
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
  const memory = options.memory.createOwner();
  let buffers:
    | {
        device: GPUDevice;
        positions: GPUBuffer;
        uvs: GPUBuffer;
        patches: GPUBuffer;
        lease: MemoryLease;
      }
    | undefined;
  const residents = new Map<string, Resident>();
  const free = Array.from(
    { length: options.capacity },
    (_, i) => options.capacity - 1 - i,
  );
  let wanted: readonly SurfaceEntry[] = [];
  let presented: SurfacePresentation | null = null;
  let refinements: ReadonlyMap<string, Refinement> = new Map();
  const records = new ArrayBuffer(options.capacity * PATCH_RECORD_BYTES);
  const floats = new Float32Array(records);
  const words = new Uint32Array(records);
  const positionsBytes = options.capacity * vertices * POSITION_BYTES;
  const uvBytes = options.capacity * vertices * UV_BYTES;
  const capacityBytes = positionsBytes + uvBytes + records.byteLength;

  const release = () => {
    mapper.setDrawState(null);
    presented = null;
    buffers?.positions.destroy();
    buffers?.uvs.destroy();
    buffers?.patches.destroy();
    buffers?.lease.release();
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
    const largestBuffer = Math.max(positionsBytes, uvBytes, records.byteLength);
    if (
      largestBuffer >
      Math.min(
        device.limits.maxStorageBufferBindingSize,
        device.limits.maxBufferSize,
      )
    ) {
      throw new RangeError("Surface buffer size exceeds the device limit");
    }
    let lease: MemoryLease;
    try {
      lease = memory.reserveRenderer(capacityBytes);
    } catch (error) {
      if (resourcePolicyError(error)) return undefined;
      throw error;
    }
    const created: GPUBuffer[] = [];
    const allocate = (label: string, size: number) => {
      const buffer = device.createBuffer({
        label,
        size,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      created.push(buffer);
      return buffer;
    };
    try {
      buffers = {
        device,
        lease,
        positions: allocate("surface positions", positionsBytes),
        uvs: allocate("surface uvs", uvBytes),
        patches: allocate("surface patches", records.byteLength),
      };
      return buffers;
    } catch (error) {
      for (const buffer of created) buffer.destroy();
      lease.release();
      throw error;
    }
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
    capacityBytes: () => capacityBytes,
    presentedFrame: () => presented,
    pick(cssX, cssY) {
      if (!presented) return undefined;
      return pickSurface(
        presented.camera,
        presented.entries.map(({ patch }) => patch),
        cssX,
        cssY,
      );
    },
    prepare() {
      const device = options.device();
      const ids = new Set(wanted.map((entry) => entry.id));
      refinements = refinementsOf(presented?.entries ?? [], wanted, ids);
      for (const [id, resident] of residents) {
        if (ids.has(id) || refinements.has(id)) continue;
        resident.pending?.submission.cancel();
        residents.delete(id);
        free.push(resident.slot);
      }
      if (!wanted.length) {
        release();
        return;
      }
      if (!device || !ensureBuffers(device)) return;
      const stage = (entry: SurfaceEntry) => {
        let resident = residents.get(entry.id);
        if (!resident) {
          const slot = free.pop();
          if (slot === undefined) return;
          resident = { slot };
          residents.set(entry.id, resident);
        }
        updateGeometry(resident, entry.patch);
      };
      const groups = [...refinements.values()];
      const children = new Set(
        groups.flatMap(({ children }) => children.map(({ id }) => id)),
      );
      for (const entry of wanted) {
        if (!children.has(entry.id)) stage(entry);
      }
      for (const group of groups) {
        // A partial replacement cannot be shown. Only stage groups that can
        // fit all of their children while the parent still holds its slot.
        const missing = group.children.filter(({ id }) => !residents.has(id));
        if (missing.length <= free.length) group.children.forEach(stage);
      }
    },
    commit(context) {
      if (!buffers) return;
      const { camera } = context;
      const drawn: SurfaceEntry[] = [];
      const pendingChildren = new Set<string>();
      const parents: SurfaceEntry[] = [];
      for (const { parent, children } of refinements.values()) {
        if (
          !residents.get(parent.id)?.uploaded ||
          children.every(
            (child) => residents.get(child.id)?.uploaded === child.patch,
          )
        ) {
          continue;
        }
        parents.push(parent);
        for (const child of children) pendingChildren.add(child.id);
      }
      for (const entry of [
        ...wanted.filter((entry) => !pendingChildren.has(entry.id)),
        ...parents,
      ]) {
        const resident = residents.get(entry.id);
        if (!resident?.uploaded) continue;
        const base = (drawn.length * PATCH_RECORD_BYTES) / 4;
        floats.set(
          cameraRelativeOffset(resident.uploaded.origin, camera.eye),
          base,
        );
        floats.set(entry.colorA, base + 4);
        floats.set(entry.colorB, base + 8);
        floats[base + 12] = entry.split;
        floats[base + 13] = entry.checks;
        words[base + 16] = resident.slot * vertices;
        drawn.push({ ...entry, patch: resident.uploaded });
      }
      buffers.device.queue.writeBuffer(
        buffers.patches,
        0,
        records,
        0,
        drawn.length * PATCH_RECORD_BYTES,
      );
      presented = { ...context, entries: drawn };
      const state: SurfaceDrawState = {
        patches: buffers.patches,
        positions: buffers.positions,
        uvs: buffers.uvs,
        instanceCount: drawn.length,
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
      memory.close();
    },
  };
};
