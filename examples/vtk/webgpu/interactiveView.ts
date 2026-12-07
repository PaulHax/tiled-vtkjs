import "@kitware/vtk.js/Rendering/WebGPU/Profiles/Geometry";
import "@kitware/vtk.js/Rendering/WebGPU/RenderWindow";
import vtkTrackballCamera from "@kitware/vtk.js/Interaction/Style/InteractorStyleTrackballCamera";
import vtkRenderer from "@kitware/vtk.js/Rendering/Core/Renderer";
import vtkRenderWindow from "@kitware/vtk.js/Rendering/Core/RenderWindow";
import vtkInteractor from "@kitware/vtk.js/Rendering/Core/RenderWindowInteractor";
import vtkConfiguration from "@kitware/vtk.js/Rendering/WebGPU/Configuration";
import type vtkWebGPURenderWindow from "@kitware/vtk.js/Rendering/WebGPU/RenderWindow";

export async function createInteractiveView(
  container: HTMLElement,
  status: HTMLElement,
) {
  const configuration = vtkConfiguration.newInstance();
  if (!(await configuration.initialize())) {
    configuration.delete();
    const message = "WebGPU required. No WebGPU adapter is available.";
    status.textContent = message;
    throw new Error(message);
  }
  const renderWindow = vtkRenderWindow.newInstance();
  const renderer = vtkRenderer.newInstance({
    background: [0.035, 0.055, 0.075],
  });
  renderWindow.addRenderer(renderer);
  const view = renderWindow.newAPISpecificView(
    "WebGPU",
  ) as unknown as vtkWebGPURenderWindow;
  view.setWebGPUConfiguration(configuration);
  view.setContainer(container);
  renderWindow.addView(view as never);
  const resize = () => {
    const dpr = window.devicePixelRatio;
    view.setSize(
      Math.max(1, Math.round(container.clientWidth * dpr)),
      Math.max(1, Math.round(container.clientHeight * dpr)),
    );
  };
  resize();
  await new Promise<void>((resolve) => {
    const subscription = view.onInitialized(() => {
      subscription.unsubscribe();
      resolve();
    });
    view.initialize();
  });
  const interactor = vtkInteractor.newInstance();
  interactor.setView(view);
  const style = vtkTrackballCamera.newInstance();
  interactor.setInteractorStyle(style);
  interactor.initialize();
  interactor.bindEvents(container);
  const observer = new ResizeObserver(() => {
    resize();
    interactor.render();
  });
  observer.observe(container);
  window.addEventListener(
    "pagehide",
    () => {
      observer.disconnect();
      interactor.unbindEvents();
      interactor.delete();
      style.delete();
      view.setContainer(null);
      renderWindow.removeView(view as never);
      view.delete();
      renderer.delete();
      renderWindow.delete();
      configuration.finalize();
      configuration.delete();
    },
    { once: true },
  );
  return { renderer, interactor, view };
}
