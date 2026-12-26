import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { sceneOrNothing } from "./scene-download";

function Artwork() {
  return <svg />;
}

describe("downloading the scene", () => {
  it("hands over the scene once it has downloaded", async () => {
    const scene = await sceneOrNothing(async () => ({ default: Artwork }));
    expect(scene.default).toBe(Artwork);
  });

  it("draws nothing, rather than failing, when the download fails", async () => {
    const { default: Scene } = await sceneOrNothing<object>(async () => {
      throw new Error("Failed to fetch dynamically imported module");
    });
    expect(renderToStaticMarkup(<Scene />)).toBe("");
  });
});
