// Shared camera route. Pure functions only: this file is also injected into
// every page as source text (exports stripped), so keep it dependency free.
//
// A pose is { lon, lat, h, range, heading, tilt } in degrees and metres:
// the camera orbits a ground target at ellipsoidal height h, looking toward
// `heading` (clockwise from north), tilted `tilt` degrees from straight down.

export const SCENES = {
  terrain: {
    // Eugene, Oregon around Autzen Stadium and Skinner Butte. USGS imagery
    // (z<=16) over AWS Terrarium elevation (z<=12), as in the explorer's
    // "united-states" region.
    geoidN: -22.39,
    fit: {
      lon: -123.085,
      lat: 44.055,
      h: 130 - 22.39,
      range: 4000,
      heading: 0,
      tilt: 50,
    },
    close: { range: 500 },
    panEastM: 600,
    orbitDeg: 30,
  },
  city: {
    // Jastrzebia Gora; the camera is the recorded native route (tracks/city.json).
    geoidN: 31.0,
    fit: {
      lon: 18.3146,
      lat: 54.8294,
      h: 60,
      range: 2500,
      heading: 0,
      tilt: 45,
    },
  },
  splats: {
    // Jastrzebia Gora Gaussian 3D Tiles. Heights are ellipsoidal.
    geoidN: 31.0,
    fit: {
      lon: 18.3146,
      lat: 54.8294,
      h: 60,
      range: 2500,
      heading: 0,
      tilt: 45,
    },
    close: { range: 250 },
    panEastM: 300,
    orbitDeg: 30,
  },
};

const smooth = (x) => x * x * (3 - 2 * x);
const metresPerDegLon = (lat) => 111320 * Math.cos((lat * Math.PI) / 180);

export function makeTrack(sceneName) {
  const s = SCENES[sceneName];
  const fit = { ...s.fit };
  const close = { ...fit, range: s.close.range };
  const panned = {
    ...close,
    lon: close.lon + s.panEastM / metresPerDegLon(close.lat),
  };
  const orbited = { ...panned, heading: panned.heading + s.orbitDeg };
  const segments = [
    { name: "fit-hold", kind: "hold", dur: 1500, from: fit, to: fit },
    { name: "zoom-in", kind: "gesture", dur: 2000, from: fit, to: close },
    { name: "close-hold", kind: "hold", dur: 2500, from: close, to: close },
    { name: "pan", kind: "gesture", dur: 1500, from: close, to: panned },
    { name: "pan-hold", kind: "hold", dur: 2500, from: panned, to: panned },
    { name: "orbit", kind: "gesture", dur: 1500, from: panned, to: orbited },
    { name: "orbit-hold", kind: "hold", dur: 5000, from: orbited, to: orbited },
    { name: "zoom-out", kind: "gesture", dur: 1000, from: orbited, to: fit },
    { name: "return-hold", kind: "hold", dur: 5000, from: fit, to: fit },
  ];
  return timedTrack(sceneName, segments, close);
}

// Continuous street navigation, followed by a turn from idle.
export function cityStreet() {
  const close = {
    lon: 18.3151761368,
    lat: 54.8291027683,
    h: 67,
    range: 48,
    heading: 0,
    tilt: 45,
  };
  const segments = [];
  let from = close;
  const add = (name, dur, change) => {
    const to = { ...from, ...change };
    segments.push({ name, kind: change ? "gesture" : "hold", dur, from, to });
    from = to;
  };
  add("start", 1500);
  for (let i = 1; i <= 4; i++) add("orbit" + i, 3000, { heading: 90 * i });
  add("panEast", 3500, { lon: close.lon + 0.00053 });
  add("panWest", 5500, { lon: close.lon - 0.00053 });
  add("inspect", 2500, { lon: close.lon, range: 38, tilt: 39 });
  add("inspectTurn", 5000, { heading: 510 });
  add("pause", 8000);
  add("resume", 4000, { heading: 630, range: close.range, tilt: close.tilt });
  add("finish", 1000);
  return timedTrack("city", segments, close);
}

export function terrainExtremes(farRange = 16_000_000) {
  const near = { ...SCENES.terrain.fit, range: 450, tilt: 0 };
  const globe = { ...near, range: farRange };
  const grazing = { ...near, tilt: 77, range: 900 };
  const distant = { ...grazing, range: 65_000 };
  const hold = (name, from, dur = 2500) => ({
    name,
    kind: "hold",
    from,
    to: from,
    dur,
  });
  const move = (name, from, to, dur) => ({
    name,
    kind: "gesture",
    from,
    to,
    dur,
  });
  return timedTrack(
    "terrain",
    [
      hold("near", near, 1000),
      move(
        farRange === 65_000 ? "overhead-out" : "to-globe",
        near,
        globe,
        3500,
      ),
      hold(farRange === 65_000 ? "wide" : "globe", globe),
      move("dive", globe, near, 3000),
      hold("overhead", near, 3500),
      move("tilt", near, grazing, 1600),
      hold("foreground", grazing),
      move("pull-back", grazing, distant, 2100),
      hold("horizon", distant, 3000),
      move("approach", distant, grazing, 2000),
      hold("return", grazing, 4000),
    ],
    near,
  );
}

function timedTrack(sceneName, segments, close) {
  const s = SCENES[sceneName];
  let t = 0;
  for (const seg of segments) {
    seg.t0 = t;
    t += seg.dur;
    seg.t1 = t;
  }
  // Settled references: every hold pose and three poses inside each gesture.
  const refs = [];
  for (const seg of segments) {
    if (seg.kind === "hold")
      refs.push({
        name: seg.name,
        t: seg.t0 + seg.dur / 2,
        pose: seg.from,
        hold: seg.name,
      });
    else
      for (const f of [0.25, 0.5, 0.75])
        refs.push({
          name: `${seg.name}-${f}`,
          t: seg.t0 + f * seg.dur,
          pose: interpolate(seg, f),
        });
  }
  return {
    scene: sceneName,
    geoidN: s.geoidN,
    duration: t,
    segments,
    refs,
    input: inputPlan(close),
  };
}

// Track replaying a camera recorded from the native explorer under real input
// (record mode: the route/route.mjs wheel zoom and orbit). Poses are
// ECEF { eye, forward, up }, so every viewer sees the identical camera.
export function makeRecordedTrack(
  rec,
  {
    fitHold = 1500,
    closeHold = 15000,
    orbitHold = 15000,
    closeEyeHeight = 142,
  } = {},
) {
  const s = rec.samples; // [t, ex, ey, ez, fx, fy, fz, ux, uy, uz]
  const mark = (label) => rec.marks.find((m) => m.label === label).t;
  const slice = (a, b) =>
    s
      .filter((r) => r[0] >= a && r[0] <= b)
      .map((r) => ({
        t: r[0] - a,
        eye: r.slice(1, 4),
        forward: r.slice(4, 7),
        up: r.slice(7, 10),
      }));
  const lastBefore = (t) => {
    const r = [...s].reverse().find((x) => x[0] <= t) ?? s[0];
    return { eye: r.slice(1, 4), forward: r.slice(4, 7), up: r.slice(7, 10) };
  };
  // A gesture ends when its pose stops changing.
  const settleOf = (a, b) => {
    const rows = s.filter((r) => r[0] >= a && r[0] <= b);
    let end = a;
    for (let i = 1; i < rows.length; i++)
      if (
        rows[i]
          .slice(1, 7)
          .some((v, k) => Math.abs(v - rows[i - 1][k + 1]) > 1e-6)
      )
        end = rows[i][0];
    return end;
  };
  const zs = mark("zoom-start"),
    ze = settleOf(zs, mark("orbit-start") - 1);
  const os = mark("orbit-start"),
    oe = settleOf(os, s[s.length - 1][0]);
  const fit = lastBefore(zs);
  let close = lastBefore(ze + 1),
    orbited = lastBefore(oe + 1);
  const zoomSamples = slice(zs, ze + 1);
  // The explorer's wheel zoom does not end at the same height on every run.
  // To hit a fixed close pose, continue the recorded zoom along its own last
  // direction (the ray through the zoom point, so that point stays put on
  // screen) at its last rate until the eye is closeEyeHeight above the
  // ellipsoid, and apply the same offset to the orbit.
  let zoomDur = ze - zs + 1;
  const height = (e) => ecefToGeodetic(e).h;
  if (closeEyeHeight && height(close.eye) > closeEyeHeight) {
    const end = zoomSamples[zoomSamples.length - 1];
    const back =
      [...zoomSamples].reverse().find((x) => x.t <= end.t - 400) ??
      zoomSamples[0];
    const dir = end.eye.map((v, i) => v - back.eye[i]);
    const len = Math.hypot(...dir);
    const unit = dir.map((v) => v / len);
    const rate =
      Math.log(height(back.eye) / height(end.eye)) / (end.t - back.t); // per ms
    const h0 = height(end.eye);
    const extraMs = Math.log(h0 / closeEyeHeight) / rate;
    const dh = height(end.eye.map((v, i) => v + unit[i])) - h0; // height change per metre along the ray
    for (let k = 1; k <= Math.ceil(extraMs / 16); k++) {
      const tk = Math.min(extraMs, k * 16);
      const target = h0 * Math.exp(-rate * tk);
      const step = (target - h0) / dh;
      zoomSamples.push({
        t: end.t + tk,
        eye: end.eye.map((v, i) => v + unit[i] * step),
        forward: end.forward,
        up: end.up,
      });
    }
    zoomDur = zoomSamples[zoomSamples.length - 1].t + 1;
    const shift = zoomSamples[zoomSamples.length - 1].eye.map(
      (v, i) => v - end.eye[i],
    );
    const move = (p) => ({ ...p, eye: p.eye.map((v, i) => v + shift[i]) });
    close = move(close);
    orbited = move(orbited);
    var orbitShift = move;
  }
  const orbitSamples = slice(os, oe + 1).map((p) =>
    orbitShift ? orbitShift(p) : p,
  );
  const segments = [
    { name: "fit-hold", kind: "hold", dur: fitHold, from: fit, to: fit },
    { name: "zoom", kind: "gesture", dur: zoomDur, samples: zoomSamples },
    {
      name: "close-hold",
      kind: "hold",
      dur: closeHold,
      from: close,
      to: close,
    },
    { name: "orbit", kind: "gesture", dur: oe - os + 1, samples: orbitSamples },
    {
      name: "orbit-hold",
      kind: "hold",
      dur: orbitHold,
      from: orbited,
      to: orbited,
    },
  ];
  let t = 0;
  for (const seg of segments) {
    seg.t0 = t;
    t += seg.dur;
    seg.t1 = t;
  }
  const refs = [
    { name: "fit-hold", t: fitHold / 2, pose: fit, hold: "fit-hold" },
    {
      name: "close-hold",
      t: segments[2].t0 + 1,
      pose: close,
      hold: "close-hold",
    },
    {
      name: "orbit-hold",
      t: segments[4].t0 + 1,
      pose: orbited,
      hold: "orbit-hold",
    },
  ];
  return {
    scene: "city",
    recorded: true,
    zoomAt: rec.zoomAt,
    duration: t,
    segments,
    refs,
    input: { start: close },
  };
}

export function interpolate(seg, f) {
  if (seg.samples) {
    const t = f * seg.dur,
      S = seg.samples;
    let i = 0;
    while (i < S.length - 2 && S[i + 1].t <= t) i++;
    const a = S[i],
      b = S[Math.min(i + 1, S.length - 1)];
    const w = b.t > a.t ? Math.max(0, Math.min(1, (t - a.t) / (b.t - a.t))) : 0;
    const mix = (x, y) => x.map((v, k) => v + (y[k] - v) * w);
    const unit = (v) => {
      const n = Math.hypot(...v);
      return v.map((x) => x / n);
    };
    return {
      eye: mix(a.eye, b.eye),
      forward: unit(mix(a.forward, b.forward)),
      up: unit(mix(a.up, b.up)),
    };
  }
  if (seg.from.eye) return seg.from;
  const e = seg.kind === "hold" ? 0 : smooth(Math.max(0, Math.min(1, f)));
  const a = seg.from,
    b = seg.to;
  const lerp = (x, y) => x + (y - x) * e;
  let dh = b.heading - a.heading;
  if (dh > 180) dh -= 360;
  if (dh < -180) dh += 360;
  return {
    lon: lerp(a.lon, b.lon),
    lat: lerp(a.lat, b.lat),
    h: lerp(a.h, b.h),
    range: Math.exp(lerp(Math.log(a.range), Math.log(b.range))),
    heading: a.heading + dh * e,
    tilt: lerp(a.tilt, b.tilt),
  };
}

export function poseAt(track, t) {
  const segs = track.segments;
  const seg = segs.find((s) => t < s.t1) ?? segs[segs.length - 1];
  return {
    pose: interpolate(seg, (t - seg.t0) / seg.dur),
    segment: seg.name,
    kind: seg.kind,
  };
}

// Input-feel run: start at the close pose, then real input events.
function inputPlan(close) {
  return { start: close };
}

// WGS84 helpers.
const A = 6378137,
  F = 1 / 298.257223563,
  E2 = F * (2 - F);
export function geodeticToEcef(lonDeg, latDeg, h) {
  const lon = (lonDeg * Math.PI) / 180,
    lat = (latDeg * Math.PI) / 180;
  const n = A / Math.sqrt(1 - E2 * Math.sin(lat) ** 2);
  return [
    (n + h) * Math.cos(lat) * Math.cos(lon),
    (n + h) * Math.cos(lat) * Math.sin(lon),
    (n * (1 - E2) + h) * Math.sin(lat),
  ];
}
export function ecefToGeodetic([x, y, z]) {
  const lon = Math.atan2(y, x),
    p = Math.hypot(x, y);
  let lat = Math.atan2(z, p * (1 - E2)),
    h = 0;
  for (let i = 0; i < 8; i++) {
    const n = A / Math.sqrt(1 - E2 * Math.sin(lat) ** 2);
    h = p / Math.cos(lat) - n;
    lat = Math.atan2(z, p * (1 - (E2 * n) / (n + h)));
  }
  return { lon: (lon * 180) / Math.PI, lat: (lat * 180) / Math.PI, h };
}
export function enuBasis(lonDeg, latDeg) {
  const lon = (lonDeg * Math.PI) / 180,
    lat = (latDeg * Math.PI) / 180;
  const east = [-Math.sin(lon), Math.cos(lon), 0];
  const north = [
    -Math.sin(lat) * Math.cos(lon),
    -Math.sin(lat) * Math.sin(lon),
    Math.cos(lat),
  ];
  const up = [
    Math.cos(lat) * Math.cos(lon),
    Math.cos(lat) * Math.sin(lon),
    Math.sin(lat),
  ];
  return { east, north, up };
}
// Camera in ECEF for a pose. heightOffset converts the pose's ellipsoidal
// target height to the height reference a viewer's terrain uses.
export function poseToEcef(p, heightOffset = 0) {
  if (p.eye)
    return {
      eye: p.eye,
      forward: p.forward,
      up: p.up,
      target: p.eye.map((v, i) => v + p.forward[i] * 100),
      range: 100,
    };
  const target = geodeticToEcef(p.lon, p.lat, p.h + heightOffset);
  const { east, north, up } = enuBasis(p.lon, p.lat);
  const hd = (p.heading * Math.PI) / 180,
    tl = (p.tilt * Math.PI) / 180;
  const horiz = [0, 1, 2].map(
    (i) => Math.cos(hd) * north[i] + Math.sin(hd) * east[i],
  );
  const eye = [0, 1, 2].map(
    (i) =>
      target[i] -
      p.range * Math.sin(tl) * horiz[i] +
      p.range * Math.cos(tl) * up[i],
  );
  const forward = [0, 1, 2].map((i) => (target[i] - eye[i]) / p.range);
  // Camera up: horizontal heading direction tilted toward the zenith.
  const camUp = [0, 1, 2].map(
    (i) => Math.cos(tl) * horiz[i] + Math.sin(tl) * up[i],
  );
  return { eye, target, forward, up: camUp };
}
