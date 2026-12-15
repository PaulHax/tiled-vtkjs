import { describe, expect, it } from "vitest";
import { attributionsOf, parseAttributionHtml } from "./attribution";

describe("parseAttributionHtml", () => {
  it("keeps OpenFreeMap text and all three links", () => {
    expect(
      parseAttributionHtml(
        '<a href="https://openfreemap.org" target="_blank">OpenFreeMap</a> <a href="https://www.openmaptiles.org/" target="_blank">&copy; OpenMapTiles</a> Data from <a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap</a>',
      ),
    ).toEqual([
      { text: "OpenFreeMap", url: "https://openfreemap.org/" },
      { text: "© OpenMapTiles", url: "https://www.openmaptiles.org/" },
      { text: "Data from" },
      {
        text: "OpenStreetMap",
        url: "https://www.openstreetmap.org/copyright",
      },
    ]);
  });

  it("reads CARTO attribution", () => {
    expect(
      parseAttributionHtml(
        '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &copy; <a href="https://carto.com/about-carto/">CARTO</a>',
      ),
    ).toEqual([
      { text: "©" },
      {
        text: "OpenStreetMap",
        url: "https://www.openstreetmap.org/copyright",
      },
      { text: "contributors ©" },
      { text: "CARTO", url: "https://carto.com/about-carto/" },
    ]);
  });

  it("drops active content and unsafe links", () => {
    const attributions = parseAttributionHtml(
      '<img src=x onerror="alert(1)">Data<script>alert(2)</script> ' +
        '<a href="javascript:alert(3)">Click</a> ' +
        "<a href='data:text/html,x' onclick=\"alert(4)\">Data URL</a> " +
        '<style>a{color:red}</style><b onmouseover="alert(5)">Bold</b> &#x3C;i&#x3E;',
    );
    expect(attributions).toEqual([
      { text: "Data" },
      { text: "Click" },
      { text: "Data URL" },
      { text: "Bold <i>" },
    ]);
    expect(JSON.stringify(attributions)).not.toMatch(
      /alert|onerror|javascript:/,
    );
  });

  it("decodes entities around broken markup", () => {
    expect(
      parseAttributionHtml(
        'Tom &amp; Jerry &quot;&#39;&lt;&gt;&#169; <a href="https://a.example/?q=1&amp;r=2">Link',
      ),
    ).toEqual([
      { text: "Tom & Jerry \"'<>©" },
      { text: "Link", url: "https://a.example/?q=1&r=2" },
    ]);
    expect(parseAttributionHtml("<a href=")).toEqual([{ text: "a href=" }]);
    expect(parseAttributionHtml("")).toEqual([]);
  });

  it("keeps unknown entities as text even when their names match object properties", () => {
    expect(parseAttributionHtml("&constructor; &toString;")).toEqual([
      { text: "&constructor; &toString;" },
    ]);
  });
  it("lists repeated credits once", () => {
    expect(
      attributionsOf([
        '<a href="https://example.org/">Example</a>',
        undefined,
        '<a href="https://example.org/">Example</a> Other',
      ]),
    ).toEqual([
      { text: "Example", url: "https://example.org/" },
      { text: "Other" },
    ]);
  });
});
