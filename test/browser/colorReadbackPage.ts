import vtkPlaneSource from "@kitware/vtk.js/Filters/Sources/PlaneSource";
import vtkActor from "@kitware/vtk.js/Rendering/Core/Actor";
import vtkMapper from "@kitware/vtk.js/Rendering/Core/Mapper";
import { createSceneHost, lookAt } from "tiled-vtkjs/webgpu";

const host = createSceneHost({
  translucency: "source-over",
  container: document.querySelector("main")!,
});
const plane = vtkPlaneSource.newInstance({
  origin: [-0.5, -0.5, 0],
  point1: [0.5, -0.5, 0],
  point2: [-0.5, 0.5, 0],
});
const mapper = vtkMapper.newInstance();
const actor = vtkActor.newInstance();
try {
  mapper.setInputConnection(plane.getOutputPort());
  actor.setMapper(mapper);
  actor.getProperty().setLighting(false);
  actor.getProperty().setColor(1, 0.5, 0.25);
  actor.getProperty().setOpacity(0.5);
  host.renderer.setPreserveColorBuffer(true);
  host.renderer.addActor(actor);
  host.setCamera(
    lookAt([0, 0, 2], [0, 0, 0], [0, 1, 0], {
      viewportCssPx: [64, 64],
      verticalFov: Math.PI / 2,
    }),
  );
  await host.ready();
  host.render({ timestamp: performance.now(), intervalMs: null });
  const { data, width, height } = await host.readColorPixels();
  const center = 4 * (Math.floor(height / 2) * width + Math.floor(width / 2));
  document.querySelector("output")!.value = JSON.stringify({
    corner: Array.from(data.subarray(0, 4)),
    center: Array.from(data.subarray(center, center + 4)),
  });
} finally {
  host.dispose();
  actor.delete();
  mapper.delete();
  plane.delete();
}
