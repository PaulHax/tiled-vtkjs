export const STARTUP_ORIGIN = { longitude: 5, latitude: 52 } as const;
export const PRIOR_HEIGHT = 0;

export const levelColor = (
  pixelZ: number,
): readonly [number, number, number] => [
  20 + 14 * pixelZ,
  220 - 12 * pixelZ,
  40 + 9 * pixelZ,
];
