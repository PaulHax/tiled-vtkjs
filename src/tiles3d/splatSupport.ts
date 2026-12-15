export const maximumOpacity = 1000;
export const opacitySupport = (opacity: number) =>
  3 + 0.7 * (Math.sqrt(1 + Math.E * Math.log(Math.max(1, opacity))) - 1);

export const maximumSupport = opacitySupport(maximumOpacity);

export function supportedRadius(opacity: number, threshold: number) {
  const alpha = Math.min(maximumOpacity, opacity);
  if (!(alpha > 0) || Math.min(1, alpha) <= threshold) return 0;
  const kernelSupport = opacitySupport(alpha);
  if (!(threshold > 0)) return kernelSupport;
  const limit =
    alpha <= 1
      ? threshold / alpha
      : -Math.expm1(Math.log1p(-threshold) / alpha);
  return Math.min(kernelSupport, Math.sqrt(-2 * Math.log(limit)));
}

/**
 * Include tuple i through its cutoff radius using the same packed floats as
 * the shader.
 */
export function includeSupportedSplat(
  pointTuples: Float32Array,
  index: number,
  baseOrigin: readonly [number, number, number],
  threshold: number,
  lowerLimit: [number, number, number],
  upperLimit: [number, number, number],
) {
  const support = supportedRadius(pointTuples[index + 3]!, threshold);
  if (!(support > 0)) return;

  const w = pointTuples[index + 8]!;
  const tileX = pointTuples[index + 9]!;
  const tileY = pointTuples[index + 10]!;
  const tileZ = pointTuples[index + 11]!;
  const squaredLength = w * w + tileX * tileX + tileY * tileY + tileZ * tileZ;
  const rotationFactor = squaredLength > 0 ? 2 / squaredLength : 0;
  const xx = tileX * tileX * rotationFactor;
  const yy = tileY * tileY * rotationFactor;
  const zz = tileZ * tileZ * rotationFactor;
  const xy = tileX * tileY * rotationFactor;
  const xz = tileX * tileZ * rotationFactor;
  const yz = tileY * tileZ * rotationFactor;
  const wx = w * tileX * rotationFactor;
  const wy = w * tileY * rotationFactor;
  const wz = w * tileZ * rotationFactor;
  const sx = pointTuples[index + 4]!;
  const sy = pointTuples[index + 5]!;
  const sz = pointTuples[index + 6]!;
  const eastward =
    support * Math.hypot(sx * (1 - yy - zz), sy * (xy - wz), sz * (xz + wy));
  const northward =
    support * Math.hypot(sx * (xy + wz), sy * (1 - xx - zz), sz * (yz - wx));
  const up =
    support * Math.hypot(sx * (xz - wy), sy * (yz + wx), sz * (1 - xx - yy));
  const centerX = baseOrigin[0] + pointTuples[index]!;
  const centerY = baseOrigin[1] + pointTuples[index + 1]!;
  const centerZ = baseOrigin[2] + pointTuples[index + 2]!;
  lowerLimit[0] = Math.min(lowerLimit[0], centerX - eastward);
  lowerLimit[1] = Math.min(lowerLimit[1], centerY - northward);
  lowerLimit[2] = Math.min(lowerLimit[2], centerZ - up);
  upperLimit[0] = Math.max(upperLimit[0], centerX + eastward);
  upperLimit[1] = Math.max(upperLimit[1], centerY + northward);
  upperLimit[2] = Math.max(upperLimit[2], centerZ + up);
}
