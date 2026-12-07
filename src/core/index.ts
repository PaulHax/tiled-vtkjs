export type { Vec3, Bounds } from "./geometry";

export {
  cursorRay,
  type CameraView,
  type PerspectiveCameraView,
  type OrthographicCameraView,
  type CursorRay,
} from "./camera";

export { validateAffineMatrix, type Mat16, type Mat4 } from "./mat4";

export {
  createMemoryPool,
  defaultMemoryBudgetBytes,
  DEFAULT_MEMORY_BUDGET_BYTES,
  type MemoryPool,
  type MemoryPoolMember,
  type MemoryPoolOptions,
  type MemoryDemand,
} from "./memoryPool";

export {
  ResourcePolicyError,
  resourcePolicyError,
  type MemoryDomain,
  type MemoryOwner,
  type MemoryLease,
  type MemoryWork,
  type MemoryResourceStats,
} from "./memoryResources";

export {
  createStreamedMemberFactoryRegistry,
  type MemberFactoryRegistration,
  type StreamedMemberFactory,
  type StreamedMemberFactoryRegistry,
} from "./memberFactoryRegistry";

export type {
  Allocation,
  StreamedWorkInputs,
  MemberPickResult,
  OcclusionResult,
  OutstandingWork,
  StreamedMember,
  StreamedMemberContext,
} from "./streamedMember";

export { scenePoint, type ScenePoint } from "./frames";

export {
  createStreamedSceneCoordinator,
  type StreamedCoordinatorMemberStats,
  type StreamedMemberRegistration,
  type StreamedMemberRegistrationOptions,
  type StreamedSceneCoordinator,
  type StreamedSceneCoordinatorOptions,
  type StreamedSceneCoordinatorStats,
} from "./streamedSceneCoordinator";



export {
  deviceBudgets,
  type DeviceBudgets,
  type DeviceEnvironment,
  type DeviceProfileInput,
} from "./deviceBudgets";
