import { expect, test } from "vitest";
import { vec } from "./geometry";
import type { SprayHit } from "./scene";
import { brushSprays, createSwayingSpray, settleSprays } from "./sway";

const HIT: SprayHit = {
  rank: 1,
  maxSwing: 2.6,
  gain: 0.25,
  radius: 30,
  points: [0, 0, 100, 0, 200, 0],
};

test("only the spray the cursor brushes sways, and it springs back to rest", () => {
  const touched = createSwayingSpray(HIT);
  const elsewhere = createSwayingSpray(HIT);
  elsewhere.origin = vec(0, 400);
  const sprays = [touched, elsewhere];

  // The cursor crosses the stem near its tip, moving down.
  for (let i = 0; i < 10; i++) {
    brushSprays(sprays, vec(180, -20 + i * 4), vec(0, 240), 1 / 60);
    settleSprays(sprays, 1 / 60);
  }
  expect(touched.isMoving).toBe(true);
  expect(Math.abs(touched.angle)).toBeGreaterThan(0.2);
  expect(Math.abs(touched.angle)).toBeLessThanOrEqual(1.6 * HIT.maxSwing);
  expect(elsewhere.isMoving).toBe(false);
  expect(elsewhere.angle).toBe(0);

  for (let i = 0; i < 600; i++) {
    settleSprays(sprays, 1 / 60);
  }
  expect(touched.isMoving).toBe(false);
  expect(touched.angle).toBe(0);
});
