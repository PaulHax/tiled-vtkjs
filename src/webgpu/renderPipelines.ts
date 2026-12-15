export type PipelineCompileMode = "sync" | "async";

type GpuState = {
  mode: PipelineCompileMode;
  pending: number;
  readonly pipelines: Map<string, GPURenderPipeline | undefined>;
  readonly listeners: Set<() => void>;
};

const deviceStates = new WeakMap<GPUDevice, GpuState>();

const pipelineState = (device: GPUDevice) => {
  let state = deviceStates.get(device);
  if (!state) {
    state = {
      mode: "sync",
      pending: 0,
      pipelines: new Map(),
      listeners: new Set(),
    };
    deviceStates.set(device, state);
  }
  return state;
};

/** Compile synchronously unless the device opts into async setup. */
export const setRenderPipelineCompileMode = (
  gpuDevice: GPUDevice,
  variant: PipelineCompileMode,
): void => {
  pipelineState(gpuDevice).mode = variant;
};

/**
 * An undefined entry reserves the key until compilation finishes. Defer
 * this draw and retry when onRenderPipelinesReady fires.
 */
export const requestRenderPipeline = (
  gpuDevice: GPUDevice,
  lookupKey: string,
  describe: () => GPURenderPipelineDescriptor,
): GPURenderPipeline | undefined => {
  const state = pipelineState(gpuDevice);
  const { pipelines, mode } = state;
  const cached = pipelines.get(lookupKey);
  if (cached) return cached;
  if (mode === "sync") return renderPipelineNow(gpuDevice, lookupKey, describe);
  if (pipelines.has(lookupKey)) return undefined;

  const description = describe();
  const compiling = gpuDevice.createRenderPipelineAsync(description);
  pipelines.set(lookupKey, undefined);
  state.pending++;
  void compiling
    .then((renderPipeline) => {
      // An upload may have needed this pipeline before compilation finished.
      if (!pipelines.get(lookupKey)) pipelines.set(lookupKey, renderPipeline);
    })
    .catch(() => {
      if (pipelines.get(lookupKey)) return;
      // Retry synchronously for WebGPU validation diagnostics.
      pipelines.delete(lookupKey);
      renderPipelineNow(gpuDevice, lookupKey, () => description);
    })
    .finally(() => {
      state.pending--;
      for (const listener of state.listeners) listener();
    });
  return undefined;
};

/** Compile on demand if this frame cannot wait. */
export const renderPipelineNow = (
  gpuDevice: GPUDevice,
  lookupKey: string,
  describe: () => GPURenderPipelineDescriptor,
): GPURenderPipeline => {
  const { pipelines } = pipelineState(gpuDevice);
  const cached = pipelines.get(lookupKey);
  if (cached) return cached;
  const renderPipeline = gpuDevice.createRenderPipeline(describe());
  pipelines.set(lookupKey, renderPipeline);
  return renderPipeline;
};

export const pendingRenderPipelines = (gpuDevice: GPUDevice): number =>
  deviceStates.get(gpuDevice)?.pending ?? 0;

/** Signal each completed compilation for this device. */
export const onRenderPipelinesReady = (
  gpuDevice: GPUDevice,
  listener: () => void,
): (() => void) => {
  const { listeners } = pipelineState(gpuDevice);
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const renderPipelinesSettled = (gpuDevice: GPUDevice): Promise<void> =>
  new Promise((fulfill) => {
    if (!pendingRenderPipelines(gpuDevice)) return fulfill();
    const unsubscribe = onRenderPipelinesReady(gpuDevice, () => {
      if (pendingRenderPipelines(gpuDevice)) return;
      unsubscribe();
      fulfill();
    });
  });
