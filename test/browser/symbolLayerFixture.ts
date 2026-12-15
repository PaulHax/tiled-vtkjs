import { lookAt } from "../../src/core/sceneCamera";

export const ORIGIN = { lon: 5, lat: 52 } as const;
export const VIEWPORT = [400, 300] as const;
const RADIANS_PER_DEGREE = 111_320;

export const cameraAt = (cameraHeight: number) =>
  lookAt([0, -3000, cameraHeight], [0, 2000, 0], [0, 0, 1], {
    viewportCssPx: VIEWPORT,
    verticalFov: Math.PI / 3,
    devicePixelRatio: 1,
  });

export const lonLatAt = (eastward: number, northward: number) => ({
  lon:
    ORIGIN.lon +
    eastward / (RADIANS_PER_DEGREE * Math.cos((ORIGIN.lat * Math.PI) / 180)),
  lat: ORIGIN.lat + northward / RADIANS_PER_DEGREE,
});

export const northOf = (latitude: number) =>
  (latitude - ORIGIN.lat) * RADIANS_PER_DEGREE;

export const ridgeHeight = (northward: number) =>
  600 * Math.exp(-(((northward - 1500) / 250) ** 2));

const tileOf = (tileZ: number) => {
  const n = 2 ** tileZ;
  const latitude = (ORIGIN.lat * Math.PI) / 180;
  return {
    z: tileZ,
    x: Math.floor(((ORIGIN.lon + 180) / 360) * n),
    y: Math.floor(((1 - Math.asinh(Math.tan(latitude)) / Math.PI) / 2) * n),
  };
};

export const TILE = tileOf(14);

type PaintColor = readonly [number, number, number, number];

export type FixtureLabel =
  | {
      readonly kind: "icon";
      readonly name: string;
      readonly east: number;
      readonly north: number;
      readonly icon: string;
      readonly size: number;
    }
  | {
      readonly kind: "text";
      readonly name: string;
      readonly east: number;
      readonly north: number;
      readonly text: string;
      readonly size: number;
      /** Tile-space line angle in radians. */
      readonly angle?: number;
      readonly color: PaintColor;
      readonly halo: PaintColor;
      readonly haloWidth: number;
      readonly haloBlur: number;
    };

const WHITE: PaintColor = [1, 1, 1, 1];
const NONE: PaintColor = [0, 0, 0, 0];

export const LABELS: readonly FixtureLabel[] = [
  {
    kind: "text",
    name: "halo",
    east: -600,
    north: -1200,
    text: "BOAB",
    size: 24,
    color: [0.15, 0.15, 0.15, 1],
    halo: WHITE,
    haloWidth: 2,
    haloBlur: 0.5,
  },
  {
    kind: "icon",
    name: "icon",
    east: 500,
    north: -1500,
    icon: "airport_11",
    size: 2,
  },
  {
    kind: "text",
    name: "line",
    east: 150,
    north: -500,
    text: "AOBAB",
    size: 20,
    angle: -0.5,
    color: [0, 0.4, 0, 1],
    halo: WHITE,
    haloWidth: 1,
    haloBlur: 0,
  },
  {
    kind: "text",
    name: "behind",
    east: 0,
    north: 3500,
    text: "BBB",
    size: 24,
    color: [1, 0, 0, 1],
    halo: NONE,
    haloWidth: 0,
    haloBlur: 0,
  },
  {
    kind: "text",
    name: "front",
    east: -700,
    north: 300,
    text: "OOO",
    size: 24,
    color: [0, 0, 1, 1],
    halo: NONE,
    haloWidth: 0,
    haloBlur: 0,
  },
];

export const atlasLabel = (content: string): FixtureLabel => ({
  kind: "text",
  name: "atlas",
  east: 0,
  north: -1500,
  text: content,
  size: 24,
  color: [0.1, 0.1, 0.1, 1],
  halo: NONE,
  haloWidth: 0,
  haloBlur: 0,
});
