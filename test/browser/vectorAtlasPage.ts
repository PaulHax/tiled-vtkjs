import { createGlyphRanges } from "../../src/vector/symbols/glyphRanges";
import { loadSprite } from "../../src/vector/symbols/sprite";
import { createGlyphAtlas } from "../../src/vector/webgpu/glyphAtlas";
import { createSpriteAtlas } from "../../src/vector/webgpu/spriteAtlas";

const GLYPH_HOST = [0, 0] as const;
const SPRITE_HOST = [160, 0] as const;

const FONT_STACK = "Synthetic Sans Regular";
const statusElement = document.querySelector<HTMLOutputElement>("#status")!;
const resume = document.querySelector<HTMLButtonElement>("#continue")!;
const renderCanvas = document.querySelector<HTMLCanvasElement>("canvas")!;
const baseOrigin = location.origin;

const shaderCode = /* wgsl */ `
@group(0) @binding(0) var glyphs: texture_2d<f32>;
@group(0) @binding(1) var sprites: texture_2d<f32>;

@vertex
fn vertexMain(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  let corner = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
  return vec4f(corner * 2.0 - 1.0, 0.0, 1.0);
}

@fragment
fn fragmentMain(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let pixel = vec2i(floor(position.xy));
  let glyph = pixel - vec2i(${GLYPH_HOST[0]}, ${GLYPH_HOST[1]});
  let sprite = pixel - vec2i(${SPRITE_HOST[0]}, ${SPRITE_HOST[1]});
  let glyphSize = vec2i(textureDimensions(glyphs));
  let spriteSize = vec2i(textureDimensions(sprites));
  if (all(glyph >= vec2i(0)) && all(glyph < glyphSize)) {
    let value = textureLoad(glyphs, glyph, 0).r;
    return vec4f(value, value, value, 1.0);
  }
  if (all(sprite >= vec2i(0)) && all(sprite < spriteSize)) {
    return vec4f(textureLoad(sprites, sprite, 0).rgb, 1.0);
  }
  return vec4f(0.0, 0.0, 0.0, 1.0);
}
`;

const acquireDevice = async () => {
  const gpuAdapter = await navigator.gpu.requestAdapter();
  if (!gpuAdapter) throw new Error("No WebGPU adapter found");
  return gpuAdapter.requestDevice();
};

/** Read pixels without GPU row alignment. */
const copyTexture = async (
  gpuDevice: GPUDevice,
  imageTexture: GPUTexture,
  texelBytes: number,
) => {
  const rowBytes = imageTexture.width * texelBytes;
  const elementStride = Math.ceil(rowBytes / 256) * 256;
  const storage = gpuDevice.createBuffer({
    size: elementStride * imageTexture.height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  const commandEncoder = gpuDevice.createCommandEncoder();
  commandEncoder.copyTextureToBuffer(
    { texture: imageTexture },
    { buffer: storage, bytesPerRow: elementStride },
    [imageTexture.width, imageTexture.height],
  );
  gpuDevice.queue.submit([commandEncoder.finish()]);
  await storage.mapAsync(GPUMapMode.READ);
  const mapped = new Uint8Array(storage.getMappedRange());
  const output = new Uint8Array(rowBytes * imageTexture.height);
  for (let currentRow = 0; currentRow < imageTexture.height; currentRow++)
    output.set(
      mapped.subarray(
        currentRow * elementStride,
        currentRow * elementStride + rowBytes,
      ),
      currentRow * rowBytes,
    );
  storage.destroy();
  return output;
};

const sameBytes = (first: Uint8Array, second: Uint8Array) =>
  first.length === second.length &&
  first.every((sample, itemIndex) => sample === second[itemIndex]);

const fontAtlas = createGlyphAtlas({ initialSize: 32, maxSize: 128 });
const iconAtlas = createSpriteAtlas({ initialSize: 32, maxSize: 64 });
const intervals = createGlyphRanges({
  url: baseOrigin + "/vector/glyphs/{fontstack}/{range}.pbf",
  fetch: (href, init) => fetch(href, init),
  onError: (cause) => {
    statusElement.value = "error: " + String(cause);
  },
});
const characterCodes = [32, 46, 65, 66, 79, 97, 106, 1041, 1046, 1054];
await intervals.load(FONT_STACK, characterCodes);
const fontGlyph = (identifier: number) =>
  intervals.glyph(FONT_STACK, identifier)!;

const draw = async (gpuDevice: GPUDevice, stage: number) => {
  const ctx = renderCanvas.getContext("webgpu")!;
  const format = navigator.gpu.getPreferredCanvasFormat();
  ctx.configure({ device: gpuDevice, format, alphaMode: "opaque" });
  const glyphTexture = fontAtlas.upload(gpuDevice);
  const spriteTexture = iconAtlas.upload(gpuDevice);
  const module = gpuDevice.createShaderModule({ code: shaderCode });
  const renderPipeline = gpuDevice.createRenderPipeline({
    layout: "auto",
    vertex: { module, entryPoint: "vertexMain" },
    fragment: { module, entryPoint: "fragmentMain", targets: [{ format }] },
  });
  const bindGroup = gpuDevice.createBindGroup({
    layout: renderPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: glyphTexture.createView() },
      { binding: 1, resource: spriteTexture.createView() },
    ],
  });
  const commandEncoder = gpuDevice.createCommandEncoder();
  const pass = commandEncoder.beginRenderPass({
    colorAttachments: [
      {
        view: ctx.getCurrentTexture().createView(),
        loadOp: "clear",
        storeOp: "store",
        clearValue: [0, 0, 0, 1],
      },
    ],
  });
  pass.setPipeline(renderPipeline);
  pass.setBindGroup(0, bindGroup);
  pass.draw(3);
  pass.end();
  gpuDevice.queue.submit([commandEncoder.finish()]);
  const pixelBuffer =
    sameBytes(
      await copyTexture(gpuDevice, glyphTexture, 1),
      fontAtlas.image().data,
    ) &&
    sameBytes(
      await copyTexture(gpuDevice, spriteTexture, 4),
      iconAtlas.image().data,
    );
  await gpuDevice.queue.onSubmittedWorkDone();
  const glyphRecords = Object.fromEntries(
    characterCodes.flatMap((identifier) => {
      const entry = fontAtlas.get(FONT_STACK, identifier);
      return entry
        ? [[identifier, [entry.x, entry.y, entry.width, entry.height]]]
        : [];
    }),
  );
  const spriteRecords = Object.fromEntries(
    ["circle_11", "airport_11", "road_2"].flatMap((identifier) => {
      const entry = iconAtlas.get(identifier);
      return entry
        ? [[identifier, [entry.x, entry.y, entry.width, entry.height]]]
        : [];
    }),
  );
  statusElement.dataset.atlas = JSON.stringify({
    phase: stage,
    glyphSize: fontAtlas.size(),
    spriteSize: iconAtlas.size(),
    glyphEntries: glyphRecords,
    spriteEntries: spriteRecords,
    readback: pixelBuffer,
    residentBytes: fontAtlas.residentBytes() + iconAtlas.residentBytes(),
  });
  statusElement.value = "phase " + stage + " drawn";
  resume.disabled = false;
  await new Promise<void>((fulfill) =>
    resume.addEventListener("click", () => fulfill(), { once: true }),
  );
  resume.disabled = true;
};

try {
  let gpuDevice = await acquireDevice();
  fontAtlas.add(FONT_STACK, [fontGlyph(32), fontGlyph(46)]);
  await draw(gpuDevice, 1);

  fontAtlas.add(
    FONT_STACK,
    characterCodes.slice(2).map((identifier) => fontGlyph(identifier)),
  );
  const spriteImage = await loadSprite({
    url: baseOrigin + "/vector/sprite/sprite",
    pixelRatio: 1,
    fetch: (href, init) => fetch(href, init),
  });
  iconAtlas.add(spriteImage);
  await draw(gpuDevice, 2);

  gpuDevice.destroy();
  await gpuDevice.lost;
  fontAtlas.release();
  iconAtlas.release();
  gpuDevice = await acquireDevice();
  await draw(gpuDevice, 3);
} catch (cause) {
  statusElement.value = "error: " + String(cause);
}
