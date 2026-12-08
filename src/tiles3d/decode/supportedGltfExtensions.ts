import { SPLAT_OPACITY_EXTENSION, SPZ_EXTENSION } from "./spz";

export const REQUIRED_EXTENSION_ALLOWLIST: ReadonlySet<string> = new Set([
  "KHR_draco_mesh_compression",
  "KHR_texture_basisu",
  "KHR_materials_unlit",
  "CESIUM_RTC",
  "KHR_mesh_quantization",
  "EXT_meshopt_compression",
  "EXT_mesh_features",
  "EXT_structural_metadata",
  "KHR_gaussian_splatting",
  SPZ_EXTENSION,
]);

export const SUPPORTED_OPTIONAL_GLTF_EXTENSIONS: ReadonlySet<string> = new Set([
  ...REQUIRED_EXTENSION_ALLOWLIST,
  SPLAT_OPACITY_EXTENSION,
]);
