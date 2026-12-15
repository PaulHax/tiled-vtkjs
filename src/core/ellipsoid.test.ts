import { describe, expect, it } from "vitest";

import { geodeticFromDegrees, geodeticToEcef } from "./ellipsoid";
import { createSceneFrame, ecefToSceneMatrix } from "./sceneFrame";

// Vitest allows half a unit in the last decimal place.
const positionDigits = -Math.log10(2e-6);
const directionDigits = -Math.log10(2e-14);
const nearPosition = (value: number) => expect.closeTo(value, positionDigits);
const nearTransform = (value: number, index: number) =>
  expect.closeTo(value, index < 12 ? directionDigits : positionDigits);

const locations = [
  {
    name: "Washington, DC",
    degrees: [-77.0353, 38.8895, 42],
    ecef: [1115263.211213453, -4844350.577238835, 3982802.6301435176],
    ecefToEnu: [
      0.9745084724707884, -0.14085195287051747, 0.17462521139632736, 0,
      0.22435070109685526, 0.6118163249114066, -0.7585166758148759, 0, 0,
      0.7783582156979276, 0.6278204265994682, 0, 0, 20892.619337253273,
      -6369758.61666796, 1,
    ],
  },
  {
    name: "89.9999 degrees north",
    degrees: [12.5, 89.9999, 100],
    ecef: [10.90480902257638, 2.4175379574457576, 6356852.314235437],
    ecefToEnu: [
      -0.21643961393810288, -0.9762960071184463, 0.0000017039579799078362, 0,
      0.9762960071199334, -0.21643961393777322, 3.777583895134131e-7, 0, 0,
      0.0000017453292520723307, 0.9999999999984769, 0, 0, 0.07477219418120029,
      -6356852.314245249, 1,
    ],
  },
  {
    name: "89.95 degrees south",
    degrees: [-45, -89.95, 0],
    ecef: [3948.978006844825, -3948.978006844824, -6356749.877460726],
    ecefToEnu: [
      0.7071067811865475, 0.7071065119402606, 0.0006170669964236504, 0,
      0.7071067811865476, -0.7071065119402605, -0.0006170669964236503, 0, 0,
      0.0008726645152351565, -0.9999996192282494, 0, 0, -37.386078012287726,
      -6356752.330557942, 1,
    ],
  },
  {
    name: "179.9999 degrees east",
    degrees: [179.9999, -16.5, 10],
    ecef: [-6117145.065887978, 10.676432221696764, -1799850.8493648125],
    ecefToEnu: [
      -0.0000017453292519115186, -0.28401534470349005, -0.9588197348667327, 0,
      -0.9999999999984769, 4.957002891034894e-7, 0.0000016734561305755039, 0, 0,
      0.958819734868193, -0.28401534470392265, 0, 1.7763568394002505e-15,
      -11630.550304458244, -6376424.669631915, 1,
    ],
  },
  {
    name: "179.9999 degrees west",
    degrees: [-179.9999, 64.8, 250],
    ecef: [-2723257.8334598355, -4.752981557241877, 5748477.160929302],
    ecefToEnu: [
      0.0000017453292519115186, 0.9048270524646413, -0.4257792915644243, 0,
      -0.9999999999984769, 0.000001579221122589822, -7.431250524266849e-7, 0, 0,
      0.4257792915650728, 0.9048270524660195, 0, 0, 16494.82539973501,
      -6360884.436773222, 1,
    ],
  },
  {
    name: "430 meters below WGS84",
    degrees: [35.5, 31.5, -430],
    ecef: [4431121.2175243255, 3160688.04747144, 3313062.343177704],
    ecefToEnu: [
      -0.5807029557109398, -0.4253741898541575, 0.6941475893745491, 0,
      0.8141155183563192, -0.30341646088527524, 0.49513066359828284, 0, 0,
      0.8526401643540923, 0.5224985647159488, 0, 0, 19039.358573761303,
      -6371876.000867431, 1,
    ],
  },
] as const;

describe("WGS84 reference frames", () => {
  it.each(locations)(
    "computes Earth-centered coordinates at $name",
    ({ degrees, ecef }) => {
      const [longitude, latitude, height] = degrees;
      expect(
        geodeticToEcef(geodeticFromDegrees(longitude, latitude, height)),
      ).toEqual(ecef.map(nearPosition));
    },
  );

  it.each(locations)(
    "builds the local east-north-up transform at $name",
    ({ degrees, ecefToEnu }) => {
      const [lon, lat, height] = degrees;
      const frameState = createSceneFrame(
        geodeticFromDegrees(lon, lat, height),
      );
      expect(ecefToSceneMatrix(frameState)).toEqual(
        ecefToEnu.map(nearTransform),
      );
    },
  );
});
