export type GoogleMapsAttributionPresenter = {
  /** Pass undefined to hide the group, or an empty list for the logo alone. */
  update(credits: readonly string[] | undefined): void;
  dispose(): void;
};

const logoUrl = new URL(
  "./google-maps-attribution-dark-gray-2x.png",
  import.meta.url,
).href;

const styles = `
  :host {
    position: absolute;
    inset: auto 8px 8px;
    z-index: 1;
    display: block;
    color: #202124;
    color-scheme: light;
    font: 12px/1.4 system-ui, sans-serif;
    text-align: start;
    pointer-events: none;
  }

  .attribution {
    position: relative;
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    max-inline-size: 100%;
    margin: 0;
    border-radius: 4px;
    background: #fff;
  }

  .brand {
    flex: none;
    padding: 12px;
    background: #fff;
    line-height: 0;
  }

  img {
    display: block;
    inline-size: 98px;
    block-size: 18px;
  }

  .credits {
    display: inline-block;
    inline-size: max-content;
    padding-inline-end: 12px;
    white-space: nowrap;
    pointer-events: auto;
  }

  details {
    padding-inline: 12px;
    pointer-events: auto;
  }

  summary {
    line-height: 42px;
    font-weight: 600;
    cursor: pointer;
  }

  .sources {
    position: absolute;
    inset-inline-start: 0;
    inset-block-end: calc(100% + 4px);
    box-sizing: border-box;
    inline-size: max-content;
    max-inline-size: 100%;
    max-block-size: min(40vh, 12rem);
    margin: 0;
    padding: 8px 12px 8px 28px;
    overflow: auto;
    overflow-wrap: anywhere;
    border: 1px solid #dadce0;
    border-radius: 4px;
    background: #fff;
  }

  .measure {
    position: absolute;
    inset: 0;
    inline-size: 0;
    block-size: 0;
    overflow: hidden;
    visibility: hidden;
  }

  [hidden] { display: none !important; }
`;

/** Mount the Google Maps credit beside the scene canvas. */
export const createGoogleMapsAttributionPresenter = (
  container: HTMLElement,
): GoogleMapsAttributionPresenter => {
  const document = container.ownerDocument;
  const host = document.createElement("div");
  host.className = "google-maps-attribution";
  const shadow = host.attachShadow({ mode: "open" });

  const stylesheet = document.createElement("style");
  stylesheet.textContent = styles;
  const attribution = document.createElement("aside");
  attribution.className = "attribution";
  attribution.setAttribute("aria-label", "Map attribution");

  const brand = document.createElement("span");
  brand.className = "brand";
  const logo = document.createElement("img");
  logo.width = 98;
  logo.height = 18;
  logo.alt = "Google Maps";
  logo.src = logoUrl;
  logo.draggable = false;
  brand.append(logo);

  const inlineCredits = document.createElement("span");
  inlineCredits.className = "credits";
  const disclosure = document.createElement("details");
  disclosure.addEventListener("pointerdown", (event) =>
    event.stopPropagation(),
  );
  disclosure.addEventListener("wheel", (event) => event.stopPropagation());
  const summary = document.createElement("summary");
  summary.textContent = "Data sources";
  const list = document.createElement("ul");
  list.className = "sources";
  disclosure.append(summary, list);

  const measure = document.createElement("span");
  measure.className = "measure";
  measure.setAttribute("aria-hidden", "true");
  const measuredCredits = document.createElement("span");
  measuredCredits.className = "credits";
  measure.append(measuredCredits);

  attribution.append(brand, inlineCredits, disclosure);
  shadow.append(stylesheet, attribution, measure);

  let current: readonly string[] | undefined;
  let disposed = false;
  let previousPosition: string | undefined;
  const fit = () => {
    if (!current) return;
    const hasCredits = current.length > 0;
    const expandedWidth =
      brand.getBoundingClientRect().width +
      measuredCredits.getBoundingClientRect().width;
    const compact =
      hasCredits && expandedWidth > host.getBoundingClientRect().width;
    inlineCredits.hidden = !hasCredits || compact;
    disclosure.hidden = !compact;
    if (!compact) disclosure.open = false;
  };
  const resize = new ResizeObserver(fit);

  const hide = () => {
    resize.disconnect();
    host.remove();
    if (
      previousPosition !== undefined &&
      container.style.position === "relative"
    )
      container.style.position = previousPosition;
    previousPosition = undefined;
    current = undefined;
    inlineCredits.textContent = "";
    measuredCredits.textContent = "";
    list.replaceChildren();
    disclosure.open = false;
  };

  return {
    update(credits) {
      if (disposed) return;
      if (credits === undefined) {
        if (current) hide();
        return;
      }
      if (
        current?.length === credits.length &&
        current.every((credit, index) => credit === credits[index])
      ) {
        return;
      }
      if (!current) {
        if (
          document.defaultView?.getComputedStyle(container).position ===
          "static"
        ) {
          previousPosition = container.style.position;
          container.style.position = "relative";
        }
        container.append(host);
        resize.observe(host);
      }
      current = [...credits];
      inlineCredits.textContent = current.join(" \u00b7 ");
      measuredCredits.textContent = inlineCredits.textContent;
      list.replaceChildren(
        ...current.map((credit) => {
          const item = document.createElement("li");
          item.textContent = credit;
          return item;
        }),
      );
      fit();
    },
    dispose() {
      disposed = true;
      hide();
    },
  };
};
