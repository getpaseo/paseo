import { expect, test } from "vitest";
import { BUTTERFLY_RANGE, understoryScene } from "./scene";

test("butterflies start and land only on in-focus leaves inside their side's range", () => {
  const scene = understoryScene();
  const perches = scene.sprays.flatMap((spray) => spray.perches.map((perch) => ({ spray, perch })));
  expect(perches.length).toBeGreaterThan(6);
  for (const { spray, perch } of perches) {
    expect(spray.layer).toBe("mid");
    // Offsets are measured inward from the spray's own side of the hero.
    const fromEdge =
      Number.parseFloat(spray.left.replace("calc(100% - ", "")) +
      (perch.side === "left" ? perch.x : -perch.x);
    expect(fromEdge).toBeGreaterThan(BUTTERFLY_RANGE.edgeMin);
    expect(fromEdge).toBeLessThan(BUTTERFLY_RANGE.edgeMax);
    expect(spray.top + perch.y).toBeGreaterThan(BUTTERFLY_RANGE.top);
    expect(spray.top + perch.y).toBeLessThan(BUTTERFLY_RANGE.bottom);
  }

  const sideOf = (id: string) => perches.find(({ perch }) => perch.id === id)?.perch.side;
  expect(scene.butterflies.map((b) => sideOf(b.perch))).toEqual(["left", "right"]);
});

test("the out-of-focus foreground never reacts to the cursor", () => {
  const scene = understoryScene();
  for (const spray of scene.sprays) {
    expect(spray.hit === null).toBe(spray.layer === "near");
  }
});
