import type vtkWebGPUDevice from "@kitware/vtk.js/Rendering/WebGPU/Device";
import type { Vector3 } from "@kitware/vtk.js/types";

import type { ResourcePipeline } from "../core/stream/resourcePipeline";

export type ResidentTile<Slot> = {
  readonly key: string;
  readonly slots: Slot[];
  /** Index of the next upload step. */
  written: number;
  ready: boolean;
  cancel?: () => void;
};

/** Retry a blocked tile only when storage is freed or becomes evictable. */
export type UploadStep = "more" | "done" | { readonly blocked: Error };

type ResidencyEvents<Tile> = Readonly<{
  resources: ResourcePipeline;
  /** Namespace for tile cache keys. */
  prefix: string;
  id: (mapTile: Tile) => string;
  member: (mapTile: Tile) => string | undefined;
  onStaged?: (mapTile: Tile) => void;
  onReady: (mapTile: Tile) => void;
  onError: (cause: unknown, mapTile: Tile) => void;
}>;

export type TileResidencySpec<Tile, Slot, Device> = ResidencyEvents<Tile> & {
  /** Throw to stop retrying this tile instance. */
  readonly upload: (
    mapTile: Tile,
    row: ResidentTile<Slot>,
    gpuDevice: Device,
  ) => UploadStep;
  /** Return true when the release makes space for blocked uploads. */
  readonly free: (mapTile: Tile, row: ResidentTile<Slot>) => boolean;
};

export type TileResidency<Tile, Slot, Device> = {
  setTiles(load: readonly Tile[], display: readonly Tile[]): void;
  ready(mapTile: Tile): boolean;
  retain(mapTile: Tile): void;
  /** Pin visible and requested tiles, then queue missing uploads. */
  prepare(device: Device, onScreen?: Iterable<Tile>): void;
  retryBlockedIf(canEvict: () => boolean): void;
  release(): void;
  /** Count this tile against the cache budget. */
  charge(mapTile: Tile, row: ResidentTile<Slot>, byteView: number): void;
  remove(mapTile: Tile, row: ResidentTile<Slot>): void;
  wants(mapTile: Tile): boolean;
  record(mapTile: Tile): ResidentTile<Slot> | undefined;
  records(): IterableIterator<[Tile, ResidentTile<Slot>]>;
};

export const createTileResidency = <
  Tile extends { readonly depth: number },
  Slot,
  Device,
>(
  definition: TileResidencySpec<Tile, Slot, Device>,
): TileResidency<Tile, Slot, Device> => {
  const { resources: assets } = definition;
  const rows = new Map<Tile, ResidentTile<Slot>>();
  const blockedTiles = new Map<Tile, number>();
  const failed = new WeakSet<Tile>();
  let capacityVersion = 0;
  let nextKey = 0;
  let requested: ReadonlySet<Tile> = new Set();

  const remove = (mapTile: Tile, row: ResidentTile<Slot>) => {
    row.cancel?.();
    if (definition.free(mapTile, row)) {
      capacityVersion += 1;
      assets.invalidate();
    }
    rows.delete(mapTile);
    assets.cache.remove(row.key);
  };

  const stageTile = (tile: Tile, device: Device) => {
    const blockedAt = blockedTiles.get(tile);
    if (blockedAt === capacityVersion || failed.has(tile)) return;
    blockedTiles.delete(tile);
    const row: ResidentTile<Slot> = {
      key: definition.prefix + definition.id(tile) + ":" + nextKey++,
      slots: [],
      written: 0,
      ready: false,
    };
    rows.set(tile, row);
    definition.onStaged?.(tile);
    const enqueueStep = () => {
      row.cancel = assets.uploads.enqueue({
        priority: () => 1,
        onError(cause) {
          failed.add(tile);
          remove(tile, row);
          definition.onError(cause, tile);
        },
        run() {
          const step = definition.upload(tile, row, device);
          if (typeof step !== "string") {
            rows.delete(tile);
            blockedTiles.set(tile, capacityVersion);
            if (blockedAt === undefined) definition.onError(step.blocked, tile);
            return;
          }
          if (step === "more") {
            row.written++;
            enqueueStep();
            return;
          }
          row.cancel = undefined;
          row.ready = true;
          definition.onReady(tile);
          assets.tileReady();
        },
      });
    };
    enqueueStep();
  };

  const markUsed = (mapTile: Tile) => {
    const row = rows.get(mapTile);
    if (row) assets.cache.markUsed(row.key, assets.frame);
    return row;
  };

  return {
    setTiles(load, display) {
      const next = new Set(load);
      for (const tile of display) next.add(tile);
      for (const tile of requested) {
        if (next.has(tile)) continue;
        blockedTiles.delete(tile);
        const row = rows.get(tile);
        if (row && !row.ready) remove(tile, row);
      }
      requested = next;
    },
    ready: (mapTile) => rows.get(mapTile)?.ready === true,
    retain(mapTile) {
      const row = rows.get(mapTile);
      if (row?.ready) assets.cache.markUsed(row.key, assets.frame);
    },
    prepare(device, onScreen = []) {
      for (const mapTile of onScreen) markUsed(mapTile);
      for (const tile of requested)
        if (!markUsed(tile)) stageTile(tile, device);
    },
    retryBlockedIf(canEvict) {
      if (!blockedTiles.size || !canEvict()) return;
      capacityVersion += 1;
      assets.invalidate();
    },
    release() {
      for (const [mapTile, row] of rows) remove(mapTile, row);
      blockedTiles.clear();
    },
    charge(mapTile, row, byteView) {
      assets.cache.add(
        row.key,
        byteView,
        mapTile.depth,
        assets.frame,
        () => remove(mapTile, row),
        definition.member(mapTile),
      );
    },
    remove,
    wants: (tile) => requested.has(tile),
    record: (mapTile) => rows.get(mapTile),
    records: () => rows.entries(),
  };
};

/** One GPU buffer holds equal-sized vtk.js pages. */
export type PageStorage = {
  allocatePage(): number | null;
  releasePage(storagePage: number): void;
  getAllocatedPageCount(): number;
  getPageCount(): number;
  grow(pageCount: number): boolean;
  setPageOrigin(page: number, baseOrigin: Vector3): void;
  getDevice(): vtkWebGPUDevice | null;
  delete(): void;
};

export const pageCapacity = (
  { limits: constraints }: GPUDevice,
  pageBytes: number,
): number =>
  Math.floor(
    Math.min(
      constraints.maxBufferSize,
      constraints.maxStorageBufferBindingSize,
    ) / pageBytes,
  );

export type PageResidencySpec<Tile, Storage> = ResidencyEvents<Tile> & {
  /** Tile type shown in errors. */
  readonly kind: string;
  readonly pageBytes: number;
  /** Override pageBytes for cache accounting. */
  readonly chargedPageBytes?: () => number;
  readonly pageCount: (mapTile: Tile) => number;
  readonly pageOrigin: (mapTile: Tile, tileIndex: number) => Vector3;
  /** Create the page pool within the device limit. */
  readonly createStorage: (
    gpuDevice: vtkWebGPUDevice,
    pageLimit: number,
  ) => Storage;
  readonly writePage: (
    store: Storage,
    mapTile: Tile,
    itemIndex: number,
    storagePage: number,
  ) => void;
  /** Tiles still in the last frame cannot be evicted. */
  readonly presented: () => Iterable<Tile>;
  /** Reset device state before queuing uploads. */
  readonly onDeviceChange: () => void;
};

export type PageResidency<Tile, Storage> = Pick<
  TileResidency<Tile, number, vtkWebGPUDevice>,
  "setTiles" | "ready" | "retain" | "record" | "records"
> & {
  prepare(gpuDevice: vtkWebGPUDevice): void;
  /** Wake uploads if a committed frame unpins cached pages. */
  presentationChanged(): void;
  release(): void;
  refreshOrigins(includes: (tile: Tile) => boolean): void;
  storage(): Storage | undefined;
  maxPages(): number;
};

/**
 * Reserve the whole tile before writing one page per job. Evict the oldest
 * staged tiles first, keeping visible and requested content.
 */
export const createPageResidency = <
  Tile extends { readonly depth: number },
  Storage extends PageStorage,
>(
  definition: PageResidencySpec<Tile, Storage>,
): PageResidency<Tile, Storage> => {
  const { kind } = definition;
  let store: Storage | undefined;
  let pageLimit = 0;

  function* evictable() {
    const onScreen = new Set(definition.presented());
    for (const entry of residentPages.records()) {
      const [tile, row] = entry;
      if (row.slots.length && !residentPages.wants(tile) && !onScreen.has(tile))
        yield entry;
    }
  }

  const retryBlocked = () =>
    residentPages.retryBlockedIf(() => !evictable().next().done);

  const reservePages = (
    mapTile: Tile,
    row: ResidentTile<number>,
    pool: Storage,
  ): { readonly blocked: Error } | undefined => {
    const tilePages = definition.pageCount(mapTile);
    if (!tilePages) return;
    if (tilePages > pageLimit)
      throw new RangeError(
        `A ${kind} tile needs ${tilePages} pages but the device allows ${pageLimit}`,
      );
    let totalPages = pool.getAllocatedPageCount() + tilePages;
    if (totalPages > pageLimit) {
      for (const [candidate, resident] of evictable()) {
        residentPages.remove(candidate, resident);
        totalPages -= resident.slots.length;
        if (totalPages <= pageLimit) break;
      }
    }
    if (totalPages > pageLimit)
      return {
        blocked: new RangeError(
          `Cannot fit ${totalPages} ${kind} pages within the ${pageLimit}-page limit`,
        ),
      };
    const capacity = pool.getPageCount();
    if (totalPages > capacity)
      pool.grow(Math.min(pageLimit, Math.max(totalPages, capacity * 2)));
    for (let index = 0; index < tilePages; index += 1) {
      const page = pool.allocatePage();
      if (page === null)
        throw new RangeError("Page allocation failed for " + kind);
      row.slots.push(page);
      pool.setPageOrigin(page, definition.pageOrigin(mapTile, index));
    }
    residentPages.charge(
      mapTile,
      row,
      tilePages * (definition.chargedPageBytes?.() ?? definition.pageBytes),
    );
  };

  const residentPages = createTileResidency<Tile, number, vtkWebGPUDevice>({
    ...definition,
    free(_, row) {
      for (const page of row.slots) store?.releasePage(page);
      return row.slots.length > 0;
    },
    upload(mapTile, row, device) {
      if (!store) {
        const graphics = device.getHandle();
        if (!graphics)
          throw new Error(`Cannot upload ${kind} data without a WebGPU device`);
        pageLimit = pageCapacity(graphics, definition.pageBytes);
        store = definition.createStorage(device, pageLimit);
      }
      if (!row.slots.length) {
        const blocked = reservePages(mapTile, row, store);
        if (blocked) return blocked;
      }
      const itemIndex = row.written;
      const page = row.slots[itemIndex];
      if (page !== undefined)
        definition.writePage(store, mapTile, itemIndex, page);
      return itemIndex + 1 >= row.slots.length ? "done" : "more";
    },
  });

  return {
    setTiles: residentPages.setTiles,
    ready: residentPages.ready,
    retain: residentPages.retain,
    record: residentPages.record,
    records: residentPages.records,
    refreshOrigins(includes) {
      if (!store) return;
      for (const [tile, { slots }] of residentPages.records()) {
        if (!includes(tile)) continue;
        for (const [i, page] of slots.entries())
          store.setPageOrigin(page, definition.pageOrigin(tile, i));
      }
    },
    prepare(gpuDevice) {
      const active = store?.getDevice();
      if (active && active !== gpuDevice) definition.onDeviceChange();
      retryBlocked();
      residentPages.prepare(gpuDevice, definition.presented());
    },
    presentationChanged: retryBlocked,
    release() {
      residentPages.release();
      store?.delete();
      store = undefined;
    },
    storage: () => store,
    maxPages: () => pageLimit,
  };
};
