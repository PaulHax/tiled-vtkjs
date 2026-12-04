import {
  resourcePolicyError,
  type MemoryLease,
  type MemoryOwner,
} from "../core/memoryResources";

/** A lazily admitted storage buffer for data shared by multiple draw records. */
export const createSurfaceStorage = (memory: MemoryOwner, label: string) => {
  let active:
    | {
        readonly device: GPUDevice;
        readonly buffer: GPUBuffer;
        readonly lease: MemoryLease;
        data?: Float32Array<ArrayBuffer>;
      }
    | undefined;
  const release = () => {
    active?.buffer.destroy();
    active?.lease.release();
    active = undefined;
  };
  const reserve = (device: GPUDevice, bytes: number) => {
    if (
      bytes >
      Math.min(
        device.limits.maxStorageBufferBindingSize,
        device.limits.maxBufferSize,
      )
    ) {
      throw new RangeError(
        `${label} exceeds the device's storage buffer limit`,
      );
    }
    if (active?.device === device && active.buffer.size >= bytes) return active;
    release();
    let lease: MemoryLease;
    try {
      lease = memory.reserveRenderer(bytes);
    } catch (error) {
      if (resourcePolicyError(error)) return;
      throw error;
    }
    try {
      active = {
        device,
        lease,
        buffer: device.createBuffer({
          label,
          size: bytes,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        }),
      };
      return active;
    } catch (error) {
      lease.release();
      throw error;
    }
  };
  return {
    release,
    reserve: (device: GPUDevice, bytes: number) =>
      reserve(device, bytes)?.buffer,
    residentBytes: () => active?.buffer.size ?? 0,
    write(
      device: GPUDevice,
      data: Float32Array<ArrayBuffer> | undefined,
    ): GPUBuffer | undefined {
      if (!data?.length) {
        release();
        return;
      }
      const active = reserve(device, data.byteLength);
      if (!active) return;
      if (active.data !== data) {
        device.queue.writeBuffer(active.buffer, 0, data);
        active.data = data;
      }
      return active.buffer;
    },
  };
};
