/** Composite sprite images and distance fields in screen space. */

export const FRAME_BYTES = 160;

/** Each row stores anchor, tint, halo, style and fade. */
export const PART_FLOATS = 20;

export const INSTANCE_BYTES = 52;

/** Depth tolerance adds a fixed distance in metres to a fraction of eye distance. */
export const OCCLUSION_RELATIVE = 0.005;
export const OCCLUSION_METRES = 1;

export const symbolShader = /* wgsl */ `
struct Frame {
  viewProjection: mat4x4f,
  // Split the placement origin relative to the eye for precision.
  deltaHigh: vec4f,
  deltaLow: vec4f,
  // Pixel bounds in left, top, width, height order.
  viewport: vec4f,
  // Pixel dimensions, CSS density and frame time in milliseconds.
  canvas: vec4f,
  // Near, far and depth multiplier. A zero far plane extends to infinity.
  depth: vec4f,
  // Transition duration in milliseconds.
  fade: vec4f,
};

struct Part {
  // Placement-relative anchor position.
  anchor: vec4f,
  color: vec4f,
  halo: vec4f,
  // CSS halo thickness and blur, then font scale.
  style: vec4f,
  // Initial and final opacity plus time since placement when fading began.
  fade: vec4f,
};

@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> parts: array<Part>;
@group(0) @binding(2) var sceneDepth: texture_depth_2d;
@group(0) @binding(3) var atlas: texture_2d<f32>;
@group(0) @binding(4) var atlasSampler: sampler;

override sdfIcon: bool = false;

fn distanceAt(uv: vec2f) -> f32 {
  let texel = textureSample(atlas, atlasSampler, uv);
  return select(texel.r, texel.a, sdfIcon);
}

struct Varyings {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
  @location(1) @interpolate(flat) part: u32,
  @location(2) opacity: f32,
};

fn clipOf(position: vec3f) -> vec4f {
  return frame.viewProjection *
    vec4f(position + frame.deltaHigh.xyz + frame.deltaLow.xyz, 1.0);
}

fn canvasOf(clip: vec4f) -> vec2f {
  let ndc = clip.xy / clip.w;
  return frame.viewport.xy +
    vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5) * frame.viewport.zw;
}

// Recover distance along the view axis from reverse depth.
fn distanceOf(depth: f32) -> f32 {
  if (frame.depth.y > 0.0) {
    return frame.depth.y - depth * (frame.depth.y - frame.depth.x);
  }
  return frame.depth.x / max(depth, 1e-30);
}

fn hidden() -> Varyings {
  var out: Varyings;
  out.position = vec4f(2.0, 2.0, 2.0, 1.0);
  out.uv = vec2f(0.0);
  out.part = 0u;
  out.opacity = 0.0;
  return out;
}

@vertex fn vertexMain(
  @builtin(vertex_index) vertex: u32,
  @location(0) position: vec3f,
  @location(1) direction: vec3f,
  @location(2) quad: vec4f,
  @location(3) rect: vec4u,
  @location(4) partIndex: u32,
) -> Varyings {
  let part = parts[partIndex];
  let progress = select(
    1.0,
    clamp((frame.canvas.w - part.fade.z) / frame.fade.x, 0.0, 1.0),
    frame.fade.x > 0.0,
  );
  let opacity = mix(part.fade.x, part.fade.y, progress);
  if (opacity <= 0.0) {
    return hidden();
  }

  // One depth comparison controls the entire symbol.
  let anchor = clipOf(part.anchor.xyz);
  if (anchor.w <= 0.0) {
    return hidden();
  }
  let size = frame.canvas.xy;
  let anchorPixel = canvasOf(anchor);
  if (all(anchorPixel >= vec2f(0.0)) && all(anchorPixel < size)) {
    let texels = vec2f(textureDimensions(sceneDepth));
    let texel = vec2u(clamp(floor(anchorPixel * frame.depth.zw), vec2f(0.0), texels - 1.0));
    let sceneDistance = distanceOf(textureLoad(sceneDepth, texel, 0));
    let anchorDistance = distanceOf(anchor.z / anchor.w);
    if (sceneDistance < anchorDistance - (${OCCLUSION_RELATIVE} * anchorDistance + ${OCCLUSION_METRES}.0)) {
      return hidden();
    }
  }

  let clip = clipOf(position);
  if (clip.w <= 0.0) {
    return hidden();
  }
  let pixel = canvasOf(clip);
  var rotation = vec2f(1.0, 0.0);
  if (any(direction != vec3f(0.0))) {
    let tip = canvasOf(clipOf(position + direction * max(clip.w * 0.01, 0.01)));
    let along = tip - pixel;
    let extent = length(along);
    if (extent > 0.0) {
      rotation = along / extent;
    }
  }
  // Vertices 1 and 2 form the shared diagonal.
  let corner = vec2f(
    select(0.0, 1.0, vertex == 1u || vertex == 4u || vertex == 5u),
    select(0.0, 1.0, vertex == 2u || vertex == 3u || vertex == 5u),
  );
  let local = quad.xy + corner * quad.zw;
  let turned = vec2f(
    local.x * rotation.x - local.y * rotation.y,
    local.x * rotation.y + local.y * rotation.x,
  );
  let at = pixel + turned * frame.canvas.z;
  var out: Varyings;
  out.position = vec4f(at.x / size.x * 2.0 - 1.0, 1.0 - at.y / size.y * 2.0, 0.0, 1.0);
  out.uv = (vec2f(rect.xy) + corner * vec2f(rect.zw)) / vec2f(textureDimensions(atlas));
  out.part = partIndex;
  out.opacity = opacity;
  return out;
}

@fragment fn iconMain(in: Varyings) -> @location(0) vec4f {
  return textureSample(atlas, atlasSampler, in.uv) * in.opacity;
}

@fragment fn haloMain(in: Varyings) -> @location(0) vec4f {
  let part = parts[in.part];
  let field = distanceAt(in.uv);
  let fontScale = part.style.z;
  let edgeGamma = 0.105 / frame.canvas.z;
  let gamma = (part.style.y * 1.19 / 8.0 + edgeGamma) / fontScale;
  let inner = 0.75 + gamma;
  let fill = smoothstep(inner - gamma, inner + gamma, field);
  let edge = (6.0 - part.style.x / fontScale) / 8.0;
  let alpha = min(smoothstep(edge - gamma, edge + gamma, field), 1.0 - fill);
  let drawn = select(0.0, 1.0, part.style.x > 0.0);
  return part.halo * (alpha * in.opacity * drawn);
}

@fragment fn fillMain(in: Varyings) -> @location(0) vec4f {
  let part = parts[in.part];
  let field = distanceAt(in.uv);
  let gamma = 0.105 / frame.canvas.z / part.style.z;
  let alpha = smoothstep(0.75 - gamma, 0.75 + gamma, field);
  return part.color * (alpha * in.opacity);
}
`;
