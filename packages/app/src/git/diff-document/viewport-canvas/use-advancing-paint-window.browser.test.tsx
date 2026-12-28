import React, { act, useCallback, useLayoutEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useSharedValue, type SharedValue } from "react-native-reanimated";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openPaintWindow, type PaintWindow } from "./paint-window";
import { useAdvancingPaintWindow } from "./use-advancing-paint-window";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const VIEWPORT = 800;

let host: HTMLDivElement;
let root: Root;
let commits = 0;
let painted: PaintWindow;
let drawnTop: SharedValue<number>;

function Diff({ documentHeight }: { documentHeight: number }) {
  drawnTop = useSharedValue(0);
  const [window, setWindow] = useState(() =>
    openPaintWindow({ top: 0, viewportHeight: VIEWPORT, documentHeight }),
  );
  const readDrawnTop = useCallback(() => drawnTop.get(), []);
  useAdvancingPaintWindow({
    window,
    onAdvance: setWindow,
    drawnTop,
    readDrawnTop,
    viewportHeight: VIEWPORT,
    documentHeight,
  });
  // Counted once committed, since React may render without showing the result.
  useLayoutEffect(() => {
    commits += 1;
    painted = window;
  });
  return null;
}

/** Runs enough frames for a scroll to reach the reaction and any commit it asks for. */
async function frames(count: number) {
  for (let frame = 0; frame < count; frame += 1) {
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  }
}

async function scrollThrough(from: number, to: number, step: number) {
  for (let top = from; step > 0 ? top <= to : top >= to; top += step) {
    drawnTop.set(top);
    await frames(1);
  }
  await frames(2);
}

async function mount(documentHeight: number) {
  await act(async () => root.render(<Diff documentHeight={documentHeight} />));
  await expect.poll(() => frames(1).then(() => painted.full)).toBe(true);
  await frames(2);
  commits = 0;
}

beforeEach(() => {
  commits = 0;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("useAdvancingPaintWindow", () => {
  it("commits nothing while a diff of thirteen viewports is flung end to end and back", async () => {
    await mount(13 * VIEWPORT);
    await scrollThrough(0, 12 * VIEWPORT, 400);
    await scrollThrough(12 * VIEWPORT, 0, -400);
    expect(commits).toBe(0);
    expect(painted).toEqual({ top: 0, bottom: 13 * VIEWPORT, full: true });
  });

  it("commits nothing inside the window of a longer diff, then moves ahead of the viewport", async () => {
    await mount(100 * VIEWPORT);
    await scrollThrough(0, 9 * VIEWPORT, 400);
    expect(commits).toBe(0);

    await scrollThrough(9 * VIEWPORT, 10 * VIEWPORT, 400);
    await expect.poll(() => painted.full).toBe(true);
    expect(commits).toBeGreaterThan(0);
    expect(painted.bottom).toBeGreaterThanOrEqual(14 * VIEWPORT);
  });

  it("follows every edge a long scroll reaches", async () => {
    await mount(100 * VIEWPORT);
    await scrollThrough(0, 40 * VIEWPORT, 400);
    await expect.poll(() => painted.full).toBe(true);
    expect(painted.top).toBeLessThanOrEqual(37 * VIEWPORT);
    expect(painted.bottom).toBeGreaterThanOrEqual(44 * VIEWPORT);
  });
});
