#!/usr/bin/env node

import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { format } from "oxfmt";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const output = resolve(
  process.argv[2] ?? resolve(projectRoot, "test/fixtures/vector"),
);

type ByteList = number[];

const varint = (value: number | bigint): ByteList => {
  let remaining = BigInt.asUintN(64, BigInt(value));
  const byteView: ByteList = [];
  do {
    const byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    byteView.push(remaining ? byte | 0x80 : byte);
  } while (remaining);
  return byteView;
};
const zigzag = (inputValue: number): bigint => {
  const big = BigInt(inputValue);
  return big < 0n ? -big * 2n - 1n : big * 2n;
};
const fieldKey = (field: number, wire: number) => varint(field * 8 + wire);
const encodeVarintField = (field: number, inputValue: number | bigint) => [
  ...fieldKey(field, 0),
  ...varint(inputValue),
];
const svarintField = (field: number, inputValue: number) =>
  encodeVarintField(field, zigzag(inputValue));
const bytesField = (field: number, byteView: ByteList): ByteList => [
  ...fieldKey(field, 2),
  ...varint(byteView.length),
  ...byteView,
];
const encodeUtf8 = (text: string) => [...new TextEncoder().encode(text)];
const encodeString = (field: number, text: string) =>
  bytesField(field, encodeUtf8(text));
const packedField = (field: number, items: number[]) =>
  bytesField(field, items.flatMap(varint));
const floatField = (field: number, value: number): ByteList => {
  const byteView = new Uint8Array(4);
  new DataView(byteView.buffer).setFloat32(0, value, true);
  return [...fieldKey(field, 5), ...byteView];
};
const doubleField = (field: number, value: number): ByteList => {
  const byteView = new Uint8Array(8);
  new DataView(byteView.buffer).setFloat64(0, value, true);
  return [...fieldKey(field, 1), ...byteView];
};

// MVT 2.1 geometry commands.

const POINT_TYPE = 1;
const LINE_STRING = 2;
const POLYGON_TYPE = 3;

const geometryCommand = (id: number, count: number) => id | (count << 3);

type Coordinate = [x: number, y: number];
type Geometry = Coordinate[] | Coordinate[][];

/** ClosePath closes each polygon ring. */
const encodeGeometry = (type: number, shape: Geometry): number[] => {
  const out: number[] = [];
  let cursorX = 0;
  let cursorY = 0;
  const writeDelta = ([x, y]: Coordinate) => {
    out.push(Number(zigzag(x - cursorX)), Number(zigzag(y - cursorY)));
    cursorX = x;
    cursorY = y;
  };
  if (type === POINT_TYPE) {
    out.push(geometryCommand(1, shape.length));
    (shape as Coordinate[]).forEach(writeDelta);
    return out;
  }
  for (const piece of shape as Coordinate[][]) {
    out.push(geometryCommand(1, 1));
    writeDelta(piece[0]!);
    out.push(geometryCommand(2, piece.length - 1));
    piece.slice(1).forEach(writeDelta);
    if (type === POLYGON_TYPE) out.push(geometryCommand(7, 1));
  }
  return out;
};

type PropertyValue =
  | string
  | { bytes: number[] }
  | boolean
  | number
  | { float: number }
  | { double: number }
  | { int: number }
  | { uint: number }
  | { sint: number };

const encodeValue = (value: PropertyValue) => {
  if (typeof value === "string") return encodeString(1, value);
  if (typeof value === "boolean") return encodeVarintField(7, value ? 1 : 0);
  if (typeof value === "number") return doubleField(3, value);
  if ("bytes" in value) return bytesField(1, value.bytes);
  if ("float" in value) return floatField(2, value.float);
  if ("double" in value) return doubleField(3, value.double);
  if ("int" in value) return encodeVarintField(4, value.int);
  if ("uint" in value) return encodeVarintField(5, value.uint);
  return svarintField(6, value.sint);
};

/** Pairs allow repeated keys. */
type FeatureProperty = [key: string, value: PropertyValue];
type TileFeature = {
  id?: number;
  type: number;
  shape?: Geometry;
  properties: FeatureProperty[];
  extra?: ByteList;
};
type LayerSection =
  | "version"
  | "name"
  | "features"
  | "keys"
  | "values"
  | "extent";
type TileLayer = {
  name: string;
  extent?: number;
  version?: number;
  features: TileFeature[];
  order?: LayerSection[];
};

const encodeLayer = ({
  name: fieldName,
  extent: tileExtent = 4096,
  version: revision = 2,
  features: mapFeatures,
  order,
}: TileLayer): ByteList => {
  const propertyNames: string[] = [];
  const items: PropertyValue[] = [];
  const keyIndices = new Map<string, number>();
  const valueIndices = new Map<string, number>();
  const intern = <T>(
    map: Map<string, number>,
    list: T[],
    item: T,
    identifier: string,
  ): number => {
    const existing = map.get(identifier);
    if (existing !== undefined) return existing;
    const position = list.length;
    list.push(item);
    map.set(identifier, position);
    return position;
  };
  const encodedFeatures = mapFeatures.map((feature) => [
    ...(feature.id === undefined ? [] : encodeVarintField(1, feature.id)),
    ...packedField(
      2,
      feature.properties.flatMap(([fieldName, value]) => [
        intern(keyIndices, propertyNames, fieldName, fieldName),
        intern(valueIndices, items, value, JSON.stringify(value)),
      ]),
    ),
    ...encodeVarintField(3, feature.type),
    ...(feature.shape === undefined
      ? []
      : packedField(4, encodeGeometry(feature.type, feature.shape))),
    ...(feature.extra ?? []),
  ]);
  const pieces: Record<LayerSection, ByteList> = {
    version: encodeVarintField(15, revision),
    name: encodeString(1, fieldName),
    features: encodedFeatures.flatMap((feature) => bytesField(2, feature)),
    keys: propertyNames.flatMap((item) => encodeString(3, item)),
    values: items.flatMap((item) => bytesField(4, encodeValue(item))),
    extent: encodeVarintField(5, tileExtent),
  };
  const defaultOrder: LayerSection[] = [
    "version",
    "name",
    "features",
    "keys",
    "values",
    "extent",
  ];
  return (order ?? defaultOrder).flatMap((piece) => pieces[piece]);
};

const encodeTile = (layers: TileLayer[]) =>
  new Uint8Array(layers.flatMap((item) => bytesField(3, encodeLayer(item))));

// 4096 tile units plus 64 units of padding.

const rectangle = (
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): Coordinate[] => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
];
const reversed = (contour: Coordinate[]) => [...contour].reverse();
const square = (localX: number, localY: number, size: number) =>
  rectangle(localX, localY, localX + size, localY + size);
const fieldNames = (latin: string, nonlatin?: string): FeatureProperty[] => [
  ["name", nonlatin ? latin + "\n" + nonlatin : latin],
  ["name:latin", latin],
  ...(nonlatin
    ? ([["name:nonlatin", nonlatin]] satisfies FeatureProperty[])
    : []),
  ["name_en", latin],
  ["name_int", latin],
];

const z14Layers: TileLayer[] = [
  {
    name: "water",
    features: [
      {
        id: 1001,
        type: POLYGON_TYPE,
        shape: [
          rectangle(-64, -64, 1400, 4160),
          reversed(square(300, 1800, 400)),
        ],
        properties: [
          ["class", "ocean"],
          ["intermittent", { uint: 0 }],
        ],
      },
      {
        id: 1002,
        type: POLYGON_TYPE,
        shape: [
          rectangle(2600, 300, 3400, 900),
          reversed(square(2900, 500, 150)),
          rectangle(3600, 400, 4000, 700),
        ],
        properties: [
          ["class", "lake"],
          ["intermittent", { uint: 0 }],
        ],
      },
      {
        id: 1003,
        type: POLYGON_TYPE,
        shape: [rectangle(3000, 3000, 3300, 3200)],
        properties: [
          ["class", "lake"],
          ["intermittent", { uint: 1 }],
        ],
      },
    ],
  },
  {
    name: "waterway",
    features: [
      {
        id: 2001,
        type: LINE_STRING,
        shape: [
          [
            [1400, 2400],
            [2000, 2600],
            [2600, 2500],
            [3200, 2900],
            [4160, 3000],
          ],
        ],
        properties: [
          ["class", "river"],
          ...fieldNames("Synthetic River", "Синтетическая река"),
          ["brunnel", "bridge"],
          ["intermittent", { uint: 0 }],
        ],
      },
      {
        id: 2002,
        type: LINE_STRING,
        shape: [
          [
            [2200, 3300],
            [2300, 3700],
            [2250, 4160],
          ],
        ],
        properties: [
          ["class", "stream"],
          ["intermittent", { uint: 1 }],
        ],
      },
    ],
  },
  {
    name: "landcover",
    features: [
      {
        id: 3001,
        type: POLYGON_TYPE,
        shape: [rectangle(1500, 100, 2400, 1000)],
        properties: [
          ["class", "wood"],
          ["subclass", "forest"],
        ],
      },
      {
        id: 3002,
        type: POLYGON_TYPE,
        shape: [rectangle(1500, 3300, 2100, 4160)],
        properties: [
          ["class", "grass"],
          ["subclass", "park"],
        ],
      },
      {
        id: 3003,
        type: POLYGON_TYPE,
        shape: [rectangle(3500, 3500, 4160, 4160)],
        properties: [
          ["class", "ice"],
          ["subclass", "glacier"],
        ],
      },
    ],
  },
  {
    name: "landuse",
    features: [
      {
        id: 4001,
        type: POLYGON_TYPE,
        shape: [
          rectangle(1450, 1100, 2550, 2300),
          reversed(rectangle(1800, 1500, 2000, 1700)),
        ],
        properties: [["class", "residential"]],
      },
      {
        id: 4002,
        type: POLYGON_TYPE,
        shape: [rectangle(2600, 1100, 3300, 1600)],
        properties: [["class", "commercial"]],
      },
    ],
  },
  {
    name: "park",
    features: [
      {
        id: 5001,
        type: POLYGON_TYPE,
        shape: [rectangle(1500, 3300, 2100, 4000)],
        properties: [
          ["class", "nature_reserve"],
          ...fieldNames("Pinecrest Reserve"),
          ["rank", { uint: 1 }],
        ],
      },
    ],
  },
  {
    name: "building",
    features: [
      ...[0, 1, 2, 3].map(
        (itemIndex): TileFeature => ({
          id: 6001 + itemIndex,
          type: POLYGON_TYPE,
          shape: [square(2650 + itemIndex * 160, 1700, 120)],
          properties: [
            ["render_height", { double: 6.5 + itemIndex * 3 }],
            ["render_min_height", { uint: itemIndex === 3 ? 3 : 0 }],
            ["colour", "#d9d0c9"],
            ["hide_3d", itemIndex === 2],
          ],
        }),
      ),
      {
        id: 6010,
        type: POLYGON_TYPE,
        shape: [
          [
            [3400, 1700],
            [3700, 1700],
            [3700, 1850],
            [3550, 1850],
            [3550, 2000],
            [3400, 2000],
          ],
          reversed(square(3450, 1750, 40)),
        ],
        properties: [
          ["render_height", { double: 21.25 }],
          ["render_min_height", { uint: 0 }],
          ["colour", "#c8bfb8"],
          ["hide_3d", false],
        ],
      },
    ],
  },
  {
    name: "boundary",
    features: [
      {
        id: 7001,
        type: LINE_STRING,
        shape: [
          [
            [-64, 200],
            [1200, 260],
            [2800, 180],
            [4160, 240],
          ],
        ],
        properties: [
          ["admin_level", { uint: 2 }],
          ["disputed", { uint: 0 }],
          ["maritime", { uint: 0 }],
          ["adm0_l", "Westland"],
          ["adm0_r", "Eastland"],
        ],
      },
      {
        id: 7002,
        type: LINE_STRING,
        shape: [
          [
            [3900, -64],
            [3850, 2000],
            [3950, 4160],
          ],
        ],
        properties: [
          ["admin_level", { uint: 4 }],
          ["disputed", { uint: 0 }],
          ["maritime", { uint: 0 }],
        ],
      },
      {
        id: 7003,
        type: LINE_STRING,
        shape: [
          [
            [-64, 3000],
            [900, 3100],
          ],
        ],
        properties: [
          ["admin_level", { uint: 2 }],
          ["disputed", { uint: 1 }],
          ["maritime", { uint: 1 }],
        ],
      },
    ],
  },
  {
    name: "aeroway",
    features: [
      {
        id: 8001,
        type: POLYGON_TYPE,
        shape: [rectangle(2600, 3300, 3400, 3900)],
        properties: [["class", "aerodrome"]],
      },
      {
        id: 8002,
        type: POLYGON_TYPE,
        shape: [rectangle(2700, 3400, 2900, 3500)],
        properties: [["class", "apron"]],
      },
      {
        id: 8003,
        type: LINE_STRING,
        shape: [
          [
            [2650, 3700],
            [3350, 3600],
          ],
        ],
        properties: [
          ["class", "runway"],
          ["ref", "09/27"],
        ],
      },
      {
        id: 8004,
        type: LINE_STRING,
        shape: [
          [
            [2800, 3500],
            [2850, 3650],
          ],
        ],
        properties: [["class", "taxiway"]],
      },
    ],
  },
  {
    name: "transportation",
    features: [
      {
        id: 9001,
        type: LINE_STRING,
        shape: [
          [
            [-64, 2800],
            [1000, 2750],
            [2500, 2200],
            [4160, 2100],
          ],
        ],
        properties: [
          ["class", "motorway"],
          ["network", "us-interstate"],
          ["oneway", { uint: 1 }],
          ["ramp", { uint: 0 }],
          ["brunnel", "bridge"],
          ["layer", { uint: 1 }],
        ],
      },
      {
        id: 9002,
        type: LINE_STRING,
        // Signed int64 case.
        shape: [
          [
            [2000, 1000],
            [2050, 1050],
          ],
        ],
        properties: [
          ["class", "primary"],
          ["oneway", { int: -1 }],
          ["ramp", { uint: 1 }],
        ],
      },
      {
        id: 9003,
        type: LINE_STRING,
        shape: [
          [
            [1500, 1050],
            [2550, 1050],
          ],
          [
            [2550, 1050],
            [3000, 1050],
            [3000, 1300],
          ],
        ],
        properties: [
          ["class", "secondary"],
          ["brunnel", "tunnel"],
          ["layer", { sint: -1 }],
        ],
      },
      {
        id: 9004,
        type: LINE_STRING,
        // Repeated vertices test degenerate segments.
        shape: [
          [
            [1600, 2000],
            [1900, 1950],
            [1650, 1900],
            [1650, 1900],
            [1950, 1850],
          ],
        ],
        properties: [
          ["class", "minor"],
          ["oneway", { uint: 0 }],
        ],
      },
      {
        id: 9005,
        type: LINE_STRING,
        shape: [
          [
            [2300, 1700],
            [2400, 1650],
            [2500, 1700],
            [2450, 1800],
            [2350, 1800],
            [2300, 1700],
          ],
        ],
        properties: [
          ["class", "tertiary"],
          ["oneway", { uint: 1 }],
        ],
      },
      {
        id: 9006,
        type: LINE_STRING,
        shape: [
          [
            [1450, 4160],
            [1450, -64],
          ],
        ],
        properties: [
          ["class", "rail"],
          ["subclass", "rail"],
        ],
      },
      {
        id: 9007,
        type: LINE_STRING,
        shape: [
          [
            [1550, 3400],
            [1800, 3600],
            [2050, 3450],
          ],
        ],
        properties: [
          ["class", "path"],
          ["subclass", "footway"],
        ],
      },
      {
        id: 9008,
        type: LINE_STRING,
        shape: [
          [
            [2700, 1300],
            [2700, 1550],
          ],
        ],
        properties: [
          ["class", "service"],
          ["service", "parking_aisle"],
        ],
      },
      {
        id: 9009,
        type: POLYGON_TYPE,
        shape: [rectangle(1300, 2000, 1420, 2300)],
        properties: [["class", "pier"]],
      },
      {
        id: 9010,
        type: LINE_STRING,
        shape: [
          [
            [200, 3500],
            [1100, 3300],
          ],
        ],
        properties: [["class", "ferry"]],
      },
    ],
  },
  {
    name: "transportation_name",
    features: [
      {
        id: 10001,
        type: LINE_STRING,
        shape: [
          [
            [1000, 2750],
            [2500, 2200],
            [4000, 2100],
          ],
        ],
        properties: [
          ["class", "motorway"],
          ["ref", "5"],
          ["ref_length", { uint: 1 }],
          ["network", "us-interstate"],
          ...fieldNames("Coastal Highway"),
        ],
      },
      {
        id: 10002,
        type: LINE_STRING,
        shape: [
          [
            [1500, 1050],
            [3000, 1050],
          ],
        ],
        properties: [
          ["class", "secondary"],
          ["ref", "OR 99"],
          ["ref_length", { uint: 5 }],
          ["network", "us-state"],
          ...fieldNames("Main Street", "Главная улица"),
        ],
      },
      {
        id: 10003,
        type: LINE_STRING,
        shape: [
          [
            [1600, 2000],
            [1950, 1850],
          ],
        ],
        properties: [["class", "minor"], ...fieldNames("Oak Street")],
      },
    ],
  },
  {
    name: "place",
    features: [
      {
        id: 11001,
        type: POINT_TYPE,
        shape: [[2100, 1400]],
        properties: [
          ["class", "city"],
          ...fieldNames("Springfield", "Спрингфилд"),
          ["rank", { uint: 4 }],
          ["capital", { uint: 4 }],
        ],
      },
      {
        id: 11002,
        type: POINT_TYPE,
        shape: [[3100, 2400]],
        properties: [
          ["class", "village"],
          ...fieldNames("Shelbyville"),
          ["rank", { uint: 12 }],
        ],
      },
      {
        id: 11003,
        type: POINT_TYPE,
        shape: [[4130, 600]],
        properties: [
          ["class", "town"],
          ...fieldNames("Ogdenville", "Огденвилль"),
          ["rank", { uint: 9 }],
        ],
      },
      {
        type: POINT_TYPE,
        shape: [[1700, 2500]],
        properties: [
          ["class", "suburb"],
          ...fieldNames("South Willowbank"),
          ["rank", { uint: 15 }],
        ],
      },
    ],
  },
  {
    name: "water_name",
    features: [
      {
        id: 12001,
        type: POINT_TYPE,
        shape: [[3000, 600]],
        properties: [
          ["class", "lake"],
          ...fieldNames("Lake Fairwater"),
          ["intermittent", { uint: 0 }],
        ],
      },
      {
        id: 12002,
        type: LINE_STRING,
        shape: [
          [
            [200, 1000],
            [600, 900],
            [1100, 1050],
          ],
        ],
        properties: [
          ["class", "ocean"],
          ...fieldNames("Synthetic Sea", "Синтетическое море"),
        ],
      },
    ],
  },
  {
    name: "aerodrome_label",
    features: [
      {
        id: 13001,
        type: POINT_TYPE,
        shape: [[3000, 3600]],
        properties: [
          ["class", "regional"],
          ...fieldNames("Springfield Airfield"),
          ["iata", "SYN"],
          ["icao", "KSYN"],
          ["ele", { sint: -12 }],
          ["ele_ft", { sint: -39 }],
        ],
      },
    ],
  },
  {
    name: "housenumber",
    features: [
      {
        id: 14001,
        type: POINT_TYPE,
        shape: [[2700, 1760]],
        properties: [["housenumber", "742"]],
      },
    ],
  },
];

const z0Layers: TileLayer[] = [
  {
    name: "water",
    features: [
      {
        id: 1,
        type: POLYGON_TYPE,
        shape: [
          rectangle(-64, -64, 4160, 4160),
          reversed(rectangle(400, 600, 1500, 2400)),
          reversed([
            [1900, 500],
            [3600, 400],
            [3800, 1800],
            [2900, 3300],
            [2100, 2600],
          ]),
        ],
        properties: [["class", "ocean"]],
      },
    ],
  },
  {
    name: "boundary",
    features: [
      {
        id: 2,
        type: LINE_STRING,
        shape: [
          [
            [1000, 600],
            [950, 1500],
            [1100, 2400],
          ],
          [
            [2600, 450],
            [2700, 2000],
          ],
        ],
        properties: [
          ["admin_level", { uint: 2 }],
          ["disputed", { uint: 0 }],
          ["maritime", { uint: 0 }],
        ],
      },
    ],
  },
  {
    name: "place",
    features: [
      {
        id: 3,
        type: POINT_TYPE,
        shape: [[900, 1500]],
        properties: [
          ["class", "continent"],
          ...fieldNames("Westland", "Вестланд"),
          ["rank", { uint: 1 }],
        ],
      },
      {
        id: 4,
        type: POINT_TYPE,
        shape: [[2800, 1500]],
        properties: [
          ["class", "country"],
          ...fieldNames("Eastland", "Истланд"),
          ["rank", { uint: 1 }],
          ["iso_a2", "EL"],
        ],
      },
    ],
  },
];

// Each wire type needs a skip path.
const unknownFields: ByteList = [
  ...encodeVarintField(14, 99),
  ...fieldKey(13, 1),
  1,
  2,
  3,
  4,
  5,
  6,
  7,
  8,
  ...encodeString(12, "ignored"),
  ...fieldKey(11, 5),
  9,
  9,
  9,
  9,
];

const edgeLayers: TileLayer[] = [
  {
    name: "values",
    features: [
      {
        id: 0,
        type: POINT_TYPE,
        shape: [[10, 20]],
        properties: [
          ["string", "plain"],
          ["empty", ""],
          ["utf8", "Zürich 東京 😀"],
          ["float", { float: 1.5 }],
          ["double", { double: -1234.5678 }],
          ["int", { int: 42 }],
          ["negative_int", { int: -9007199254740991 }],
          ["uint", { uint: 2 ** 40 }],
          ["sint", { sint: -77 }],
          ["true", true],
          ["false", false],
          // Repeated keys use the final value.
          ["string", "repeated"],
        ],
      },
      {
        id: Number.MAX_SAFE_INTEGER,
        type: POINT_TYPE,
        shape: [
          [100, 100],
          [-50, 4200],
          [4096, 0],
        ],
        properties: [["uint", { uint: 0 }]],
        extra: unknownFields,
      },
      {
        type: 0,
        properties: [["kind", "unknown geometry"]],
      },
      {
        type: POLYGON_TYPE,
        // Infer exterior winding from the first ring and skip degenerate rings.
        shape: [
          reversed(rectangle(0, 0, 1000, 1000)),
          rectangle(100, 100, 200, 200),
          [
            [500, 500],
            [600, 500],
            [700, 500],
          ],
          reversed(rectangle(2000, 2000, 3000, 3000)),
          rectangle(2100, 2100, 2200, 2200),
          rectangle(2500, 2500, 2600, 2600),
        ],
        properties: [["kind", "reversed winding"]],
      },
    ],
  },
  {
    name: "small_extent",
    extent: 512,
    version: 1,
    order: ["extent", "keys", "values", "features", "name", "version"],
    features: [
      {
        id: 7,
        type: LINE_STRING,
        shape: [
          [
            [0, 0],
            [511, 3],
            [-8, 520],
          ],
        ],
        properties: [["kind", "scaled up"]],
      },
    ],
  },
  {
    name: "large_extent",
    extent: 16384,
    features: [
      {
        id: 8,
        type: LINE_STRING,
        shape: [
          [
            [1, 3],
            [16383, 5],
            [-3, 16385],
          ],
        ],
        properties: [["kind", "scaled down"]],
      },
    ],
  },
  {
    name: "odd_extent",
    extent: 4000,
    features: [
      {
        id: 9,
        type: LINE_STRING,
        shape: [
          [
            [0, 0],
            [4000, 1],
            [1000, 3999],
          ],
        ],
        properties: [["kind", "scaled by a fraction"]],
      },
    ],
  },
  {
    name: "invalid_utf8",
    features: [
      {
        id: 10,
        type: POINT_TYPE,
        shape: [[100, 100]],
        properties: [["name", { bytes: [0x41, 0xff, 0x42] }]],
      },
    ],
  },
  { name: "empty", features: [] },
];

const edgeTile = new Uint8Array([...unknownFields, ...encodeTile(edgeLayers)]);

// The name fits only across joined lines.
const splitPiece = (
  x0: number,
  x1: number,
  fieldName: string,
): TileFeature => ({
  type: LINE_STRING,
  shape: [
    [
      [x0, 2000],
      [x1, 2000],
    ],
  ],
  properties: [["class", "secondary"], ...fieldNames(fieldName)],
});
const splitLayers: TileLayer[] = [
  {
    name: "transportation_name",
    features: [
      splitPiece(1600, 2200, "Long Canal Street"),
      splitPiece(1000, 1600, "Long Canal Street"),
      splitPiece(2800, 3400, "Long Canal Street"),
      splitPiece(2200, 2800, "Long Canal Street"),
      splitPiece(3400, 3700, "Short Lane"),
    ],
  },
];

// Give each malformed tile one fault.

const z14 = encodeTile(z14Layers);
const rawData = (...pieces: ByteList[]) => new Uint8Array(pieces.flat());
const encodeLayerBytes = (...fields: ByteList[]) =>
  bytesField(3, fields.flat());
const encodeName = encodeString(1, "broken");
const featureBytes = (...fields: ByteList[]) => bytesField(2, fields.flat());
const pointFeature = (geometryValues: number[], extra: ByteList = []) =>
  featureBytes(
    encodeVarintField(3, POINT_TYPE),
    packedField(4, geometryValues),
    extra,
  );

type InvalidTile = [name: string, bytes: Uint8Array, error: string];

const malformed: InvalidTile[] = [
  [
    "truncated-buffer",
    z14.subarray(0, z14.length - 10),
    "exceeds the message boundary",
  ],
  ["truncated-varint", rawData(fieldKey(3, 2), [0xff]), "Incomplete varint"],
  [
    "length-past-end",
    rawData(fieldKey(3, 2), varint(100), [1, 2, 3]),
    "exceeds the message boundary",
  ],
  [
    "varint-too-long",
    rawData(
      fieldKey(4, 0),
      Array.from({ length: 10 }, () => 0x80),
      [1],
    ),
    "exceeds ten bytes",
  ],
  ["unknown-wire-type", rawData(fieldKey(4, 6), [0]), "Invalid wire type 6"],
  ["group-wire-type", rawData(fieldKey(4, 3)), "Invalid wire type 3"],
  [
    "wrong-wire-type",
    rawData(encodeLayerBytes(encodeName, encodeVarintField(2, 5))),
    "expected wire type 2 but received 0",
  ],
  [
    "missing-name",
    rawData(encodeLayerBytes(encodeVarintField(5, 4096))),
    "Missing layer name",
  ],
  [
    "unsupported-version",
    rawData(encodeLayerBytes(encodeName, encodeVarintField(15, 3))),
    "cannot decode version 3",
  ],
  [
    "extent-zero",
    rawData(encodeLayerBytes(encodeName, encodeVarintField(5, 0))),
    "requires a positive extent",
  ],
  [
    "zero-length-geometry",
    rawData(
      encodeLayerBytes(
        encodeName,
        featureBytes(encodeVarintField(3, POLYGON_TYPE), bytesField(4, [])),
      ),
    ),
    "lacks geometry",
  ],
  [
    "missing-geometry",
    rawData(
      encodeLayerBytes(
        encodeName,
        featureBytes(encodeVarintField(3, LINE_STRING)),
      ),
    ),
    "lacks geometry",
  ],
  [
    "command-count-overrun",
    rawData(
      encodeLayerBytes(
        encodeName,
        pointFeature([
          geometryCommand(1, 1),
          2,
          2,
          geometryCommand(2, 100),
          2,
          2,
        ]),
      ),
    ),
    "exceeds available geometry",
  ],
  [
    "command-count-zero",
    rawData(
      encodeLayerBytes(encodeName, pointFeature([geometryCommand(1, 0)])),
    ),
    "zero repeat count",
  ],
  [
    "lineto-before-moveto",
    rawData(
      encodeLayerBytes(encodeName, pointFeature([geometryCommand(2, 1), 2, 2])),
    ),
    "LineTo requires a preceding MoveTo",
  ],
  [
    "closepath-count",
    rawData(
      encodeLayerBytes(
        encodeName,
        pointFeature([geometryCommand(1, 1), 2, 2, geometryCommand(7, 2)]),
      ),
    ),
    "ClosePath expects one repeat but received 2",
  ],
  [
    "closepath-first",
    rawData(
      encodeLayerBytes(encodeName, pointFeature([geometryCommand(7, 1)])),
    ),
    "ClosePath requires a preceding MoveTo",
  ],
  [
    "unknown-command",
    rawData(
      encodeLayerBytes(encodeName, pointFeature([geometryCommand(3, 1), 2, 2])),
    ),
    "Invalid geometry command 3",
  ],
  [
    "truncated-parameters",
    rawData(
      encodeLayerBytes(
        encodeName,
        featureBytes(
          encodeVarintField(3, POINT_TYPE),
          bytesField(4, [geometryCommand(1, 1), 2, 0x80]),
        ),
      ),
    ),
    "Incomplete varint",
  ],
  [
    "coordinate-out-of-range",
    rawData(
      encodeLayerBytes(
        encodeName,
        pointFeature([geometryCommand(1, 1), Number(zigzag(2 ** 40)), 0]),
      ),
    ),
    "coordinate exceeds range",
  ],
  [
    "unknown-geometry-type",
    rawData(
      encodeLayerBytes(encodeName, featureBytes(encodeVarintField(3, 9))),
    ),
    "Invalid geometry type 9",
  ],
  [
    "odd-tags",
    rawData(
      encodeLayerBytes(
        encodeName,
        encodeString(3, "k"),
        bytesField(4, encodeString(1, "v")),
        pointFeature([geometryCommand(1, 1), 2, 2], packedField(2, [0, 0, 0])),
      ),
    ),
    "unpaired tag index",
  ],
  [
    "tag-key-out-of-range",
    rawData(
      encodeLayerBytes(
        encodeName,
        encodeString(3, "k"),
        bytesField(4, encodeString(1, "v")),
        pointFeature([geometryCommand(1, 1), 2, 2], packedField(2, [5, 0])),
      ),
    ),
    "invalid key index 5",
  ],
  [
    "tag-value-out-of-range",
    rawData(
      encodeLayerBytes(
        encodeName,
        encodeString(3, "k"),
        bytesField(4, encodeString(1, "v")),
        pointFeature([geometryCommand(1, 1), 2, 2], packedField(2, [0, 3])),
      ),
    ),
    "invalid value index 3",
  ],
  [
    "empty-value",
    rawData(encodeLayerBytes(encodeName, bytesField(4, []))),
    "contains no data",
  ],
];

type DistanceSample = (
  x: number,
  y: number,
  width: number,
  height: number,
) => number;

const BORDER_SIZE = 3;
const sdf = (
  width: number,
  height: number,
  inside: DistanceSample,
): ByteList => {
  const w = width + 2 * BORDER_SIZE;
  const h = height + 2 * BORDER_SIZE;
  const imageBitmap: ByteList = [];
  for (let localY = 0; localY < h; localY++)
    for (let localX = 0; localX < w; localX++) {
      const separation = inside(
        localX + 0.5 - BORDER_SIZE,
        localY + 0.5 - BORDER_SIZE,
        width,
        height,
      );
      imageBitmap.push(
        Math.max(0, Math.min(255, Math.round(192 - separation * 8))),
      );
    }
  return imageBitmap;
};
// Distances inside the shape are negative.
const rect: DistanceSample = (x, y, width, height) => {
  const deltaX = Math.abs(x - width / 2) - width / 2;
  const deltaY = Math.abs(y - height / 2) - height / 2;
  return (
    Math.hypot(Math.max(deltaX, 0), Math.max(deltaY, 0)) +
    Math.min(Math.max(deltaX, deltaY), 0)
  );
};
const contour: DistanceSample = (x, y, width, height) => {
  const r = Math.min(width, height) / 2;
  const d = Math.hypot(x - width / 2, y - height / 2);
  return Math.abs(d - r * 0.7) - r * 0.3;
};
const bar: DistanceSample = (x, y, width, height) =>
  Math.min(
    rect(x, y, width, height / 3),
    rect(x, y - (2 * height) / 3, width, height / 3),
  );

/** Spaces advance the pen without drawing. */
type FontGlyph = {
  id: number;
  width: number;
  height: number;
  left: number;
  top: number;
  advance: number;
  shape?: DistanceSample;
};

const encodeGlyph = ({
  id: identifier,
  width: boxWidth,
  height: boxHeight,
  left,
  top: topEdge,
  advance: advanceWidth,
  shape,
}: FontGlyph): ByteList => [
  ...encodeVarintField(1, identifier),
  ...(boxWidth && boxHeight && shape
    ? bytesField(2, sdf(boxWidth, boxHeight, shape))
    : []),
  ...encodeVarintField(3, boxWidth),
  ...encodeVarintField(4, boxHeight),
  ...svarintField(5, left),
  ...svarintField(6, topEdge),
  ...encodeVarintField(7, advanceWidth),
];

const FONT_FAMILY = "Synthetic Sans Regular";
const glyphRange = (
  interval: string,
  fontGlyphs: FontGlyph[],
  extra: ByteList = [],
) =>
  new Uint8Array(
    bytesField(1, [
      ...encodeString(1, FONT_FAMILY),
      ...encodeString(2, interval),
      ...fontGlyphs.flatMap((fontGlyph) =>
        bytesField(3, [...encodeGlyph(fontGlyph), ...extra]),
      ),
    ]),
  );

const latinGlyphs: FontGlyph[] = [
  { id: 32, width: 0, height: 0, left: 0, top: -26, advance: 6 },
  { id: 46, width: 3, height: 3, left: 1, top: -23, advance: 5, shape: rect },
  { id: 65, width: 14, height: 17, left: 0, top: -7, advance: 14, shape: rect },
  { id: 66, width: 11, height: 17, left: 2, top: -7, advance: 13, shape: bar },
  {
    id: 79,
    width: 15,
    height: 17,
    left: 1,
    top: -7,
    advance: 17,
    shape: contour,
  },
  {
    id: 97,
    width: 10,
    height: 12,
    left: 1,
    top: -12,
    advance: 12,
    shape: contour,
  },
  { id: 106, width: 6, height: 21, left: -2, top: -9, advance: 5, shape: rect },
];
const cyrillicGlyphs: FontGlyph[] = [
  {
    id: 1041,
    width: 11,
    height: 17,
    left: 2,
    top: -7,
    advance: 13,
    shape: bar,
  },
  {
    id: 1046,
    width: 19,
    height: 17,
    left: 0,
    top: -7,
    advance: 19,
    shape: rect,
  },
  {
    id: 1054,
    width: 15,
    height: 17,
    left: 1,
    top: -7,
    advance: 17,
    shape: contour,
  },
];

const u32 = (inputValue: number) => [
  (inputValue >>> 24) & 255,
  (inputValue >>> 16) & 255,
  (inputValue >>> 8) & 255,
  inputValue & 255,
];
const chunk = (type: string, payload: ByteList) => {
  const body = [...new TextEncoder().encode(type), ...payload];
  return [
    ...u32(payload.length),
    ...body,
    ...u32(crc32(Uint8Array.from(body))),
  ];
};
const encodedImage = (width: number, height: number, pixelColor: ByteList) => {
  const rowCount: ByteList = [];
  for (let localY = 0; localY < height; localY++)
    rowCount.push(
      0,
      ...pixelColor.slice(localY * width * 4, (localY + 1) * width * 4),
    );
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...chunk("IHDR", [...u32(width), ...u32(height), 8, 6, 0, 0, 0]),
    ...chunk("IDAT", [...deflateSync(Uint8Array.from(rowCount), { level: 0 })]),
    ...chunk("IEND", []),
  ]);
};

type PixelRgba = [r: number, g: number, b: number, a: number];
/** Icon sizes use the 1x atlas. */
type SpriteIcon = {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  stretchX?: [from: number, to: number][];
  content?: [left: number, top: number, right: number, bottom: number];
  /** Icon coordinates span [0, 1]. */
  paint: (u: number, v: number) => PixelRgba;
};

const icons: SpriteIcon[] = [
  {
    id: "circle_11",
    x: 0,
    y: 0,
    width: 11,
    height: 11,
    paint: (u, v) =>
      Math.hypot(u - 0.5, v - 0.5) <= 0.45 ? [32, 32, 32, 255] : [0, 0, 0, 0],
  },
  {
    id: "airport_11",
    x: 11,
    y: 0,
    width: 11,
    height: 11,
    paint: (u, v) =>
      Math.abs(u - 0.5) < 0.12 || Math.abs(v - 0.45) < 0.1
        ? [40, 90, 200, 255]
        : [0, 0, 0, 0],
  },
  {
    id: "road_2",
    x: 0,
    y: 11,
    width: 22,
    height: 14,
    stretchX: [[4, 18]],
    content: [4, 3, 18, 11],
    paint: (u, v) =>
      u < 0.08 || u > 0.92 || v < 0.1 || v > 0.9
        ? [120, 120, 120, 255]
        : [255, 255, 255, 200],
  },
];
const buildSprite = (ratio: number): { json: string; png: Uint8Array } => {
  const boxWidth = 24 * ratio;
  const boxHeight = 26 * ratio;
  const pixelColor = Array.from({ length: boxWidth * boxHeight * 4 }, () => 0);
  const itemIndex: JsonObject = {};
  for (const iconImage of icons) {
    const w = iconImage.width * ratio;
    const h = iconImage.height * ratio;
    for (let localY = 0; localY < h; localY++)
      for (let localX = 0; localX < w; localX++) {
        const cursor =
          ((iconImage.y * ratio + localY) * boxWidth +
            iconImage.x * ratio +
            localX) *
          4;
        pixelColor.splice(
          cursor,
          4,
          ...iconImage.paint((localX + 0.5) / w, (localY + 0.5) / h),
        );
      }
    itemIndex[iconImage.id] = {
      x: iconImage.x * ratio,
      y: iconImage.y * ratio,
      width: w,
      height: h,
      pixelRatio: ratio,
      ...(iconImage.stretchX
        ? {
            stretchX: iconImage.stretchX.map((pair) =>
              pair.map((inputValue) => inputValue * ratio),
            ),
          }
        : {}),
      ...(iconImage.content
        ? { content: iconImage.content.map((value) => value * ratio) }
        : {}),
    };
  }
  return {
    json: jsonText(itemIndex),
    png: encodedImage(boxWidth, boxHeight, pixelColor),
  };
};

type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;
type JsonObject = { [lookupKey: string]: JsonValue };

const SOURCE_ID = "openmaptiles";
const polygonal = [
  "match",
  ["geometry-type"],
  ["MultiPolygon", "Polygon"],
  true,
  false,
];
const linear = [
  "match",
  ["geometry-type"],
  ["LineString", "MultiLineString"],
  true,
  false,
];
const isPoint = [
  "match",
  ["geometry-type"],
  ["MultiPoint", "Point"],
  true,
  false,
];
const caption = (separator: string): JsonValue[] => [
  "case",
  ["has", "name:nonlatin"],
  ["concat", ["get", "name:latin"], separator, ["get", "name:nonlatin"]],
  ["coalesce", ["get", "name_en"], ["get", "name"]],
];
const outline: JsonObject = {
  "text-color": "#3a3a3a",
  "text-halo-blur": 0.8,
  "text-halo-color": "rgba(255,255,255,0.85)",
  "text-halo-width": 1.2,
};
const layerStyle = (
  identifier: string,
  type: string,
  sourceLayerName: string | undefined,
  fields: JsonObject,
): JsonObject => ({
  id: identifier,
  type,
  ...(sourceLayerName === undefined
    ? {}
    : { source: SOURCE_ID, "source-layer": sourceLayerName }),
  ...fields,
});
const roadClasses = (classes: string[]): JsonValue[] => [
  "match",
  ["get", "class"],
  classes,
  true,
  false,
];
const arteries = ["primary", "secondary", "tertiary", "trunk"];
const highwayNetworks = ["us-highway", "us-interstate", "us-state"];

const positronMapStyle: JsonObject = {
  version: 8,
  sources: {
    ne2_shaded: {
      type: "raster",
      tiles: ["shaded/{z}/{x}/{y}.png"],
      tileSize: 256,
      maxzoom: 6,
    },
    [SOURCE_ID]: { type: "vector", url: "tiles.json" },
  },
  sprite: "../sprite/sprite",
  glyphs: "../glyphs/{fontstack}/{range}.pbf",
  layers: [
    layerStyle("background", "background", undefined, {
      paint: { "background-color": "rgb(240,241,238)" },
    }),
    layerStyle("park", "fill", "park", {
      filter: polygonal,
      paint: { "fill-color": "rgb(226, 231, 224)" },
    }),
    layerStyle("water", "fill", "water", {
      filter: ["all", polygonal, ["!=", ["get", "brunnel"], "tunnel"]],
      paint: { "fill-antialias": true, "fill-color": "rgb(188, 198, 204)" },
    }),
    layerStyle("landcover_glacier", "fill", "landcover", {
      maxzoom: 8,
      filter: ["all", polygonal, ["==", ["get", "subclass"], "glacier"]],
      paint: {
        "fill-color": "hsl(200,10%,97%)",
        "fill-opacity": ["interpolate", ["linear"], ["zoom"], 0, 1, 8, 0.4],
      },
    }),
    layerStyle("landuse_residential", "fill", "landuse", {
      maxzoom: 16,
      filter: ["all", polygonal, ["==", ["get", "class"], "residential"]],
      paint: {
        "fill-color": "#e7e7e1",
        "fill-opacity": [
          "interpolate",
          ["exponential", 0.6],
          ["zoom"],
          8,
          0.9,
          9,
          0.5,
        ],
      },
    }),
    layerStyle("landcover_wood", "fill", "landcover", {
      minzoom: 10,
      filter: ["all", polygonal, ["==", ["get", "class"], "wood"]],
      paint: {
        "fill-color": "rgba(214,222,214,0.9)",
        // An optional interpolation argument exercises the style grammar.
        "fill-opacity": ["interpolate", ["linear", 1], ["zoom"], 8, 0, 12, 1],
      },
    }),
    layerStyle("aeroway_area", "fill", "aeroway", {
      minzoom: 11,
      filter: ["all", polygonal, roadClasses(["aerodrome", "apron"])],
      paint: {
        "fill-antialias": true,
        "fill-color": "hsla(0,0%,88%,0.6)",
        "fill-opacity": ["interpolate", ["linear"], ["zoom"], 11, 0.3, 14, 1],
      },
    }),
    layerStyle("building", "fill", "building", {
      minzoom: 12,
      paint: {
        "fill-antialias": true,
        "fill-color": "#eae",
        "fill-outline-color": "rgb(214, 214, 212)",
      },
    }),
    layerStyle("waterway", "line", "waterway", {
      filter: linear,
      paint: { "line-color": "hsl(200,15%,76%)" },
    }),
    layerStyle("tunnel_secondary_casing", "line", "transportation", {
      minzoom: 5.8,
      filter: [
        "all",
        linear,
        [
          "all",
          ["==", ["get", "brunnel"], "tunnel"],
          ["==", ["get", "class"], "secondary"],
        ],
      ],
      layout: { "line-cap": "butt", "line-join": "miter" },
      paint: {
        "line-color": "rgb(210, 210, 210)",
        "line-dasharray": [3, 3],
        "line-width": [
          "interpolate",
          ["exponential", 1.3],
          ["zoom"],
          6,
          0.5,
          20,
          24,
        ],
      },
    }),
    layerStyle("aeroway_runway", "line", "aeroway", {
      minzoom: 12,
      filter: roadClasses(["runway"]),
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": "hsl(0,0%,86%)",
        "line-opacity": 1,
        "line-width": [
          "interpolate",
          ["exponential", 1.35],
          ["zoom"],
          12,
          3,
          20,
          40,
        ],
      },
    }),
    layerStyle("aeroway_taxiway", "line", "aeroway", {
      minzoom: 12,
      filter: roadClasses(["taxiway"]),
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": "hsl(0,0%,88%)",
        "line-width": [
          "interpolate",
          ["exponential", 1.25],
          ["zoom"],
          13,
          1.5,
          20,
          18,
        ],
      },
    }),
    layerStyle("ferry", "line", "transportation", {
      minzoom: 10,
      filter: ["all", linear, ["==", ["get", "class"], "ferry"]],
      paint: {
        "line-color": "rgba(160, 180, 200, 0.8)",
        "line-dasharray": [2, 0],
        "line-width": 1,
      },
    }),
    layerStyle("highway_path", "line", "transportation", {
      filter: ["all", linear, ["==", ["get", "class"], "path"]],
      layout: { "line-cap": "butt", "line-join": "round" },
      paint: {
        "line-color": "rgb(232,232,232)",
        "line-dasharray": [1, 1],
        "line-opacity": 0.9,
        "line-width": [
          "interpolate",
          ["exponential", 1.2],
          ["zoom"],
          13,
          1,
          20,
          8,
        ],
      },
    }),
    layerStyle("highway_minor", "line", "transportation", {
      minzoom: 8,
      filter: ["all", linear, roadClasses(["minor", "service", "track"])],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": [
          "interpolate",
          ["linear"],
          ["zoom"],
          13,
          "hsl(0,0%,96%)",
          16,
          "#fff",
        ],
        "line-opacity": ["interpolate", ["linear"], ["zoom"], 8, 0.5, 12, 1],
        "line-width": [
          "interpolate",
          ["exponential", 1.4],
          ["zoom"],
          13,
          1.6,
          20,
          22,
        ],
      },
    }),
    layerStyle("highway_major_casing", "line", "transportation", {
      minzoom: 12.2,
      filter: ["all", linear, roadClasses(arteries)],
      layout: { "line-cap": "butt", "line-join": "miter" },
      paint: {
        "line-color": "rgb(214,214,214)",
        "line-dasharray": [12, 0],
        "line-width": [
          "interpolate",
          ["exponential", 1.3],
          ["zoom"],
          10,
          3,
          20,
          26,
        ],
      },
    }),
    layerStyle("highway_major_inner", "line", "transportation", {
      minzoom: 12.2,
      filter: ["all", linear, roadClasses(arteries)],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": "#fff",
        "line-width": [
          "interpolate",
          ["exponential", 1.3],
          ["zoom"],
          10,
          2,
          20,
          22,
        ],
      },
    }),
    layerStyle("bridge_motorway", "line", "transportation", {
      minzoom: 6,
      filter: [
        "all",
        linear,
        ["==", ["get", "brunnel"], "bridge"],
        ["==", ["get", "class"], "motorway"],
        ["!", ["has", "toll"]],
      ],
      layout: { "line-cap": "butt", "line-join": "miter" },
      paint: {
        "line-color": [
          "interpolate",
          ["linear"],
          ["zoom"],
          6,
          "rgb(225,225,225)",
          14,
          "rgb(250,250,250)",
        ],
        "line-width": [
          "interpolate",
          ["exponential", 1.4],
          ["zoom"],
          6,
          0.6,
          20,
          30,
        ],
      },
    }),
    // Equal layout and filters allow geometry reuse.
    layerStyle("railway", "line", "transportation", {
      minzoom: 13,
      filter: ["all", linear, ["==", ["get", "class"], "rail"]],
      paint: {
        "line-color": "#ddd",
        "line-width": [
          "interpolate",
          ["exponential", 1.3],
          ["zoom"],
          13,
          1,
          20,
          3,
        ],
      },
    }),
    layerStyle("railway_dashline", "line", "transportation", {
      minzoom: 13,
      filter: ["all", linear, ["==", ["get", "class"], "rail"]],
      paint: {
        "line-color": "#fafafa",
        "line-dasharray": [3, 3],
        "line-width": [
          "interpolate",
          ["exponential", 1.3],
          ["zoom"],
          13,
          0.6,
          20,
          2,
        ],
      },
    }),
    layerStyle("boundary_state", "line", "boundary", {
      minzoom: 3,
      filter: [
        "all",
        [">=", ["get", "admin_level"], 3],
        ["<=", ["get", "admin_level"], 6],
        ["!=", ["get", "maritime"], 1],
      ],
      layout: { "line-join": "round" },
      paint: {
        "line-color": "rgb(228, 228, 228)",
        "line-dasharray": [1, 2],
        "line-width": ["interpolate", ["linear"], ["zoom"], 3, 1, 22, 15],
      },
    }),
    layerStyle("boundary_country", "line", "boundary", {
      filter: [
        "all",
        ["==", ["get", "admin_level"], 2],
        ["==", ["get", "maritime"], 0],
        ["!", ["has", "claimed_by"]],
        ["==", ["typeof", ["get", "disputed"]], "number"],
      ],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": "rgb(200, 204, 208)",
        "line-width": [
          "interpolate",
          ["exponential", 1.1],
          ["zoom"],
          3,
          1,
          22,
          20,
        ],
      },
    }),
    layerStyle("waterway_line_label", "symbol", "waterway", {
      minzoom: 10,
      filter: linear,
      layout: {
        "symbol-placement": "line",
        "symbol-spacing": 350,
        "text-field": caption(" "),
        "text-font": ["Synthetic Sans Italic"],
        "text-letter-spacing": 0.2,
        "text-max-width": 5,
        "text-size": 13,
      },
      paint: {
        "text-color": "hsl(210,20%,60%)",
        "text-halo-color": "rgba(255,255,255,0.7)",
        "text-halo-width": 1.5,
      },
    }),
    layerStyle("water_name_point_label", "symbol", "water_name", {
      filter: isPoint,
      layout: {
        "text-field": caption("\n"),
        "text-font": ["Synthetic Sans Italic"],
        "text-letter-spacing": 0.2,
        "text-max-width": 5,
        "text-size": ["interpolate", ["linear"], ["zoom"], 0, 10, 8, 14],
      },
      paint: {
        "text-color": "#4a5f8c",
        "text-halo-color": "rgba(255,255,255,0.7)",
        "text-halo-width": 1.5,
      },
    }),
    layerStyle("highway_name_major", "symbol", "transportation_name", {
      minzoom: 12.2,
      filter: roadClasses(arteries),
      layout: {
        "symbol-placement": "line",
        "text-field": caption(" "),
        "text-font": ["Synthetic Sans Regular"],
        "text-rotation-alignment": "map",
        "text-size": ["interpolate", ["linear"], ["zoom"], 13, 12, 14, 13],
      },
      paint: {
        "text-color": "#666",
        "text-halo-blur": 0.5,
        "text-halo-width": 1,
      },
    }),
    layerStyle("highway_name_path", "symbol", "transportation_name", {
      minzoom: 15.5,
      filter: ["==", ["get", "class"], "path"],
      layout: {
        "symbol-placement": "line",
        "text-field": caption(" "),
        "text-font": ["Synthetic Sans Regular"],
        "text-rotation-alignment": "map",
        "text-size": 12,
      },
      paint: {
        "text-color": "hsl(30,0%,62%)",
        "text-halo-color": "#f8f4f0",
        "text-halo-width": 0.5,
      },
    }),
    layerStyle("highway_shield", "symbol", "transportation_name", {
      minzoom: 11,
      filter: [
        "all",
        ["<=", ["get", "ref_length"], 6],
        linear,
        ["match", ["get", "network"], highwayNetworks, false, true],
      ],
      layout: {
        "icon-image": ["concat", "road_", ["to-string", ["get", "ref_length"]]],
        "icon-rotation-alignment": "viewport",
        "icon-size": 1,
        "symbol-placement": ["step", ["zoom"], "point", 11, "line"],
        "symbol-spacing": 200,
        "text-field": ["to-string", ["get", "ref"]],
        "text-font": ["Synthetic Sans Regular"],
        "text-rotation-alignment": "viewport",
        "text-size": 10,
      },
    }),
    layerStyle("highway_shield_us", "symbol", "transportation_name", {
      minzoom: 11,
      filter: [
        "all",
        ["<=", ["get", "ref_length"], 6],
        linear,
        ["match", ["get", "network"], highwayNetworks, true, false],
      ],
      layout: {
        "icon-image": [
          "concat",
          ["get", "network"],
          "_",
          ["get", "ref_length"],
        ],
        "icon-rotation-alignment": "viewport",
        "icon-size": 1,
        "symbol-placement": ["step", ["zoom"], "point", 7, "line"],
        "symbol-spacing": 200,
        "text-field": ["to-string", ["get", "ref"]],
        "text-font": ["Synthetic Sans Bold"],
        "text-rotation-alignment": "viewport",
        "text-size": 10,
      },
    }),
    layerStyle("airport", "symbol", "aerodrome_label", {
      minzoom: 11,
      // Valid as either a legacy or expression filter.
      filter: ["all", ["has", "iata"]],
      layout: {
        "icon-image": "airport_11",
        "icon-size": 1,
        "text-anchor": "top",
        "text-field": caption("\n"),
        "text-font": ["Synthetic Sans Regular"],
        "text-max-width": 9,
        "text-offset": [0, 0.6],
        "text-optional": true,
        "text-padding": 2,
        "text-size": 12,
      },
      paint: {
        "text-color": "#666",
        "text-halo-blur": 0.5,
        "text-halo-color": "#ffffff",
        "text-halo-width": 1,
      },
    }),
    layerStyle("label_other", "symbol", "place", {
      minzoom: 8,
      filter: [
        "match",
        ["get", "class"],
        ["city", "continent", "country", "state", "town", "village"],
        false,
        true,
      ],
      layout: {
        "text-field": caption("\n"),
        "text-font": ["Synthetic Sans Italic"],
        "text-letter-spacing": 0.1,
        "text-max-width": 9,
        "text-size": ["interpolate", ["linear"], ["zoom"], 8, 9, 12, 10],
        "text-transform": "uppercase",
      },
      paint: outline,
    }),
    layerStyle("label_village", "symbol", "place", {
      minzoom: 9,
      filter: ["==", ["get", "class"], "village"],
      layout: {
        "icon-allow-overlap": true,
        "icon-image": ["step", ["zoom"], "circle_11", 10, ""],
        "icon-optional": false,
        "icon-size": 0.2,
        "text-anchor": "bottom",
        "text-field": caption("\n"),
        "text-font": ["Synthetic Sans Regular"],
        "text-max-width": 8,
        "text-size": [
          "interpolate",
          ["exponential", 1.2],
          ["zoom"],
          7,
          10,
          11,
          12,
        ],
      },
      paint: outline,
    }),
    layerStyle("label_city", "symbol", "place", {
      minzoom: 3,
      filter: [
        "all",
        ["==", ["get", "class"], "city"],
        ["!=", ["get", "capital"], 2],
      ],
      layout: {
        "icon-allow-overlap": true,
        "icon-image": ["step", ["zoom"], "circle_11", 9, ""],
        "icon-optional": false,
        "icon-size": 0.4,
        "text-anchor": "bottom",
        "text-field": caption("\n"),
        "text-font": ["Synthetic Sans Bold"],
        "text-max-width": 8,
        "text-offset": [0, -0.1],
        "text-size": [
          "interpolate",
          ["exponential", 1.2],
          ["zoom"],
          4,
          11,
          7,
          13,
          11,
          18,
        ],
        "text-transform": "uppercase",
      },
      paint: outline,
    }),
  ],
};

const positronSource: JsonObject = {
  tilejson: "3.0.0",
  tiles: ["../{z}/{x}/{y}.mvt"],
  minzoom: 0,
  maxzoom: 14,
  bounds: [-180, -85.05113, 180, 85.05113],
  attribution:
    '<a href="https://synthetic.invalid/" target="_blank">Synthetic Tiles</a> &copy; Fixture Data',
};

const jsonText = (value: JsonValue) => JSON.stringify(value, null, 2);

// carto.streets v2 attributes.

const cartoNames = (fieldName: string, english?: string): FeatureProperty[] => [
  ["name", fieldName],
  ...(english ? ([["name:en", english]] satisfies FeatureProperty[]) : []),
];
const roadLayer = (
  category: string,
  kindDetail: string,
  shape: Coordinate[],
  extra: FeatureProperty[] = [],
): TileFeature => ({
  type: LINE_STRING,
  shape: [shape],
  properties: [
    ["kind", category],
    ["kind_detail", kindDetail],
    ["is_tunnel", false],
    ["is_bridge", false],
    ["min_zoom", 10],
    ...extra,
  ],
});

const cartoLayers: TileLayer[] = [
  {
    name: "landuse",
    features: [
      {
        type: POLYGON_TYPE,
        shape: [rectangle(-64, -64, 4160, 1700)],
        properties: [["kind", "residential"]],
      },
      {
        type: POLYGON_TYPE,
        shape: [rectangle(2600, 2600, 3800, 3700)],
        properties: [["kind", "park"]],
      },
    ],
  },
  {
    name: "water",
    features: [
      {
        type: POLYGON_TYPE,
        shape: [rectangle(300, 2300, 1500, 3300)],
        properties: [["kind", "lake"], ...cartoNames("AOA", "OAO")],
      },
      {
        type: LINE_STRING,
        shape: [
          [
            [-64, 1900],
            [1500, 2000],
            [2900, 2150],
            [4160, 2250],
          ],
        ],
        properties: [["kind", "river"], ...cartoNames("OOO")],
      },
      {
        type: POINT_TYPE,
        shape: [[900, 2800]],
        properties: [["kind", "lake"], ...cartoNames("AOA", "OAO")],
      },
    ],
  },
  {
    name: "boundaries",
    features: [
      {
        type: LINE_STRING,
        shape: [
          [
            [2300, -64],
            [2300, 4160],
          ],
        ],
        properties: [
          ["kind", "region"],
          ["kind_detail", 4],
        ],
      },
    ],
  },
  {
    name: "roads",
    features: [
      roadLayer(
        "major_road",
        "primary",
        [
          [-64, 1000],
          [4160, 1000],
        ],
        cartoNames("BOA"),
      ),
      roadLayer(
        "minor_road",
        "residential",
        [
          [1700, -64],
          [1700, 4160],
        ],
        cartoNames("AB"),
      ),
      roadLayer(
        "path",
        "footway",
        [
          [1700, 3000],
          [4160, 3000],
        ],
        [["is_tunnel", true]],
      ),
      roadLayer("rail", "rail", [
        [-64, 3800],
        [4160, 3800],
      ]),
    ],
  },
  {
    name: "buildings",
    features: [
      [1900, 300],
      [2500, 300],
      [3100, 300],
      [1900, 1200],
      [2500, 1200],
    ].map(([localX, localY]) => ({
      type: POLYGON_TYPE,
      shape: [square(localX!, localY!, 400)],
      properties: [["layer", 0]],
    })),
  },
  {
    name: "places",
    features: [
      {
        type: POINT_TYPE,
        shape: [[2900, 1500]],
        properties: [
          ["kind", "locality"],
          ["kind_detail", "city"],
          ["population_rank", 9],
          ["min_zoom", 4],
          ...cartoNames("BAB", "OBO"),
        ],
      },
      {
        type: POINT_TYPE,
        shape: [[1300, 1850]],
        properties: [
          ["kind", "neighbourhood"],
          ["kind_detail", "neighbourhood"],
          ["min_zoom", 12],
          ...cartoNames("a.a"),
        ],
      },
    ],
  },
];

// Alpha encodes distance with the contour at 192.
const cartoIcons = (ratio: number): { json: string; png: Uint8Array } => {
  const size = 15 * ratio;
  const pixelColor: ByteList = [];
  for (let localY = 0; localY < size; localY++)
    for (let localX = 0; localX < size; localX++) {
      const outOfBounds =
        (Math.hypot(localX + 0.5 - size / 2, localY + 0.5 - size / 2) -
          4.5 * ratio) /
        ratio;
      pixelColor.push(
        0,
        0,
        0,
        Math.max(0, Math.min(255, Math.round(192 - 32 * outOfBounds))),
      );
    }
  return {
    json: jsonText({
      "circle-11": {
        x: 0,
        y: 0,
        width: size,
        height: size,
        pixelRatio: ratio,
        sdf: true,
      },
    }),
    png: encodedImage(size, size, pixelColor),
  };
};

const CARTO_SOURCE_ID = "carto";
const makeCartoLayer = (
  identifier: string,
  type: string,
  sourceLayerName: string,
  fields: JsonObject,
): JsonObject => ({
  id: identifier,
  type,
  source: CARTO_SOURCE_ID,
  "source-layer": sourceLayerName,
  ...fields,
});
const cartoName: JsonValue[] = [
  "coalesce",
  ["get", "name:en"],
  ["get", "name"],
];
const cartoFonts = ["Synthetic Sans Bold", FONT_FAMILY];
const isKind = (kind: string): JsonValue[] => ["==", ["get", "kind"], kind];
const roadLayers = (prefix: string, connection: boolean): JsonObject[] => [
  makeCartoLayer(prefix + "major_case", "line", "roads", {
    minzoom: 6,
    filter: [
      "all",
      isKind("major_road"),
      ["==", ["get", "is_tunnel"], connection],
    ],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: {
      "line-color": "#d8d8d8",
      "line-width": {
        stops: [
          [8, 1.5],
          [14, 10],
          [16, 20],
        ],
      },
    },
  }),
  makeCartoLayer(prefix + "minor_fill", "line", "roads", {
    minzoom: 12,
    filter: [
      "all",
      isKind("minor_road"),
      ["==", ["get", "is_tunnel"], connection],
    ],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: {
      "line-color": "#ffffff",
      "line-width": {
        stops: [
          [12, 1],
          [14, 4],
          [16, 8],
        ],
      },
    },
  }),
  makeCartoLayer(prefix + "major_fill", "line", "roads", {
    minzoom: 6,
    filter: [
      "all",
      isKind("major_road"),
      ["==", ["get", "is_tunnel"], connection],
    ],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: {
      "line-color": "#ffffff",
      "line-width": {
        stops: [
          [8, 0.5],
          [14, 7],
          [16, 16],
        ],
      },
    },
  }),
  makeCartoLayer(prefix + "path", "line", "roads", {
    minzoom: 13,
    filter: ["all", isKind("path"), ["==", ["get", "is_tunnel"], connection]],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: {
      "line-color": "#c9c3bd",
      "line-width": {
        stops: [
          [13, 1],
          [16, 2],
        ],
      },
      "line-dasharray": {
        stops: [
          [13, [2, 2]],
          [16, [3, 3]],
        ],
      },
    },
  }),
];

const cartoMapStyle: JsonObject = {
  version: 8,
  name: "Synthetic CARTO Positron",
  sources: {
    [CARTO_SOURCE_ID]: {
      type: "vector",
      tiles: ["{z}/{x}/{y}.mvt"],
      minzoom: 0,
      maxzoom: 14,
      attribution:
        '<a href="https://synthetic.invalid/carto" target="_blank">Synthetic CARTO Schema</a> &copy; Fixture Data',
    },
  },
  sprite: "sprite",
  glyphs: "../glyphs/{fontstack}/{range}.pbf",
  layers: [
    {
      id: "background",
      type: "background",
      layout: { visibility: "visible" },
      paint: { "background-color": "#f6f5f2", "background-opacity": 1 },
    },
    makeCartoLayer("landuse_residential", "fill", "landuse", {
      filter: isKind("residential"),
      paint: {
        "fill-color": "#efede8",
        "fill-translate-anchor": "map",
      },
    }),
    makeCartoLayer("park", "fill", "landuse", {
      filter: isKind("park"),
      paint: { "fill-color": "#dfe9d6" },
    }),
    makeCartoLayer("water_shadow", "fill", "water", {
      filter: ["==", ["geometry-type"], "Polygon"],
      paint: {
        "fill-color": "#b8c4c9",
        "fill-translate-anchor": "map",
        "fill-translate": {
          stops: [
            [0, [0, 2]],
            [14, [0, 1]],
            [17, [0, 2]],
          ],
        },
      },
    }),
    makeCartoLayer("water", "fill", "water", {
      filter: ["==", ["geometry-type"], "Polygon"],
      paint: { "fill-color": "#cdd6da", "fill-antialias": true },
    }),
    makeCartoLayer("waterway", "line", "water", {
      filter: ["==", ["geometry-type"], "LineString"],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": "#cdd6da",
        "line-width": {
          stops: [
            [10, 1],
            [14, 4],
          ],
        },
      },
    }),
    makeCartoLayer("boundary_region", "line", "boundaries", {
      filter: ["==", ["get", "kind_detail"], 4],
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": "#c6c0cc",
        "line-width": {
          stops: [
            [4, 0.5],
            [14, 2],
          ],
        },
        "line-dasharray": [1, 3],
        "line-offset": 0,
      },
    }),
    ...roadLayers("tunnel_", true),
    ...roadLayers("road_", false),
    makeCartoLayer("rail_dash", "line", "roads", {
      minzoom: 12,
      filter: isKind("rail"),
      paint: {
        "line-color": "#d4d1cd",
        "line-width": {
          stops: [
            [12, 1.5],
            [16, 3],
          ],
        },
        "line-dasharray": [5, 3],
      },
    }),
    makeCartoLayer("building", "fill", "buildings", {
      minzoom: 13,
      paint: { "fill-color": "#e2dfda", "fill-antialias": true },
    }),
    makeCartoLayer("building-top", "fill", "buildings", {
      minzoom: 13,
      filter: [">=", ["coalesce", ["get", "layer"], 0], 0],
      paint: {
        "fill-color": "#ebe9e5",
        "fill-outline-color": "#d9d5cf",
        "fill-translate": {
          base: 1,
          stops: [
            [13, [0, 0]],
            [16, [-3, -3]],
          ],
        },
        "fill-opacity": {
          base: 1,
          stops: [
            [13, 0],
            [15, 1],
          ],
        },
      },
    }),
    makeCartoLayer("watername_lake", "symbol", "water", {
      minzoom: 8,
      filter: ["all", ["==", ["geometry-type"], "Point"], isKind("lake")],
      layout: {
        "text-field": ["step", ["zoom"], cartoName, 12, ["get", "name"]],
        "text-font": ["Synthetic Sans Italic", FONT_FAMILY],
        "text-size": {
          stops: [
            [10, 10],
            [14, 13],
          ],
        },
        "text-pitch-alignment": "auto",
        "symbol-avoid-edges": false,
      },
      paint: {
        "text-color": "#7c929c",
        "text-halo-color": "#f6f5f2",
        "text-halo-width": 1,
      },
    }),
    makeCartoLayer("roadname_major", "symbol", "roads", {
      minzoom: 12,
      filter: ["all", ["has", "name"], isKind("major_road")],
      layout: {
        "symbol-placement": "line",
        "text-field": ["get", "name"],
        "text-font": cartoFonts,
        "text-size": {
          stops: [
            [12, 10],
            [16, 13],
          ],
        },
        "symbol-spacing": 250,
        "text-rotation-alignment": "auto",
      },
      paint: {
        "text-color": "#7a7a7a",
        "text-halo-color": "#ffffff",
        "text-halo-width": 1,
      },
    }),
    makeCartoLayer("place_neighbourhood", "symbol", "places", {
      minzoom: 12,
      filter: isKind("neighbourhood"),
      layout: {
        "text-field": ["step", ["zoom"], cartoName, 13, ["get", "name"]],
        "text-font": cartoFonts,
        "text-size": {
          stops: [
            [12, 10],
            [16, 13],
          ],
        },
        "text-transform": {
          stops: [
            [12, "none"],
            [14, "uppercase"],
          ],
        },
        "text-letter-spacing": 0.1,
      },
      paint: {
        "text-color": "#8a96a0",
        "text-halo-color": "#f6f5f2",
        "text-halo-width": 1,
      },
    }),
    makeCartoLayer("place_city_dot", "symbol", "places", {
      minzoom: 4,
      filter: [
        "all",
        isKind("locality"),
        ["==", ["get", "kind_detail"], "city"],
      ],
      layout: {
        "text-field": ["step", ["zoom"], cartoName, 13, ["get", "name"]],
        "text-font": cartoFonts,
        "text-size": {
          stops: [
            [8, 12],
            [14, 16],
          ],
        },
        "text-anchor": "left",
        "text-offset": [0.8, 0],
        "icon-image": "circle-11",
        "icon-size": 1,
        "symbol-sort-key": ["-", 20, ["get", "population_rank"]],
      },
      paint: {
        "text-color": "#5d6b76",
        "text-halo-color": "#ffffff",
        "text-halo-width": 1.2,
        "icon-color": "#d0402f",
        "icon-halo-color": "#ffffff",
        "icon-halo-width": 1.5,
        "icon-translate-anchor": "map",
      },
    }),
  ],
};

const encodeSprites = (
  prefix: string,
  make: (ratio: number) => { json: string; png: Uint8Array },
): [string, Uint8Array | string][] =>
  [1, 2].flatMap((ratio) => {
    const spriteSheet = make(ratio);
    const fieldName = prefix + (ratio === 1 ? "" : "@2x");
    return [
      [fieldName + ".json", spriteSheet.json],
      [fieldName + ".png", spriteSheet.png],
    ];
  });

const paths = new Map<string, Uint8Array | string>([
  ["omt-z14.mvt", z14],
  ["omt-z0.mvt", encodeTile(z0Layers)],
  ["edge-cases.mvt", edgeTile],
  ["split-lines.mvt", encodeTile(splitLayers)],
  ...malformed.map(([fieldName, byteView]): [string, Uint8Array] => [
    "malformed/" + fieldName + ".mvt",
    byteView,
  ]),
  [
    "malformed/errors.json",
    jsonText(
      Object.fromEntries(
        malformed.map(([fieldName, , cause]) => [fieldName + ".mvt", cause]),
      ),
    ),
  ],
  [
    "glyphs/" + FONT_FAMILY + "/0-255.pbf",
    glyphRange("0-255", latinGlyphs, encodeVarintField(15, 1)),
  ],
  [
    "glyphs/" + FONT_FAMILY + "/1024-1279.pbf",
    glyphRange("1024-1279", cyrillicGlyphs),
  ],
  ...encodeSprites("sprite/sprite", buildSprite),
  ["style/positron.json", jsonText(positronMapStyle)],
  ["style/tiles.json", jsonText(positronSource)],
  ["carto/14/2621/6331.mvt", encodeTile(cartoLayers)],
  ...encodeSprites("carto/sprite", cartoIcons),
  ["carto/style.json", jsonText(cartoMapStyle)],
]);

await rm(resolve(output, "malformed"), { recursive: true, force: true });
for (const [fieldName, payload] of paths) {
  const filePath = resolve(output, fieldName);
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(
    filePath,
    typeof payload === "string"
      ? (await format(filePath, payload, { printWidth: 80 })).code
      : payload,
  );
}
