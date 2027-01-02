import React, { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { ResizableDockFrame } from "@/shell-layout/resizable-dock-frame";
import { mouse } from "@/test/resize";
import { useEdgeResize } from "./use-edge-resize";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
let host: HTMLDivElement;

beforeEach(async () => {
  vi.stubGlobal("React", React);
  await page.viewport(900, 600);
  host = document.createElement("div");
  host.style.cssText =
    "position: fixed; top: 0; left: 0; width: 600px; height: 200px; display: flex; flex-direction: row;";
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const FILL = { flex: 1 };
const POINTER_Y = 100;

interface PanelProps {
  width: number;
  maximum: number;
  onResize: (width: number) => void;
  enabled?: boolean;
}

/** A panel whose clamp is a new function on every render, as an inline worklet would be. */
function Panel({ width, maximum, onResize, enabled = true }: PanelProps) {
  const resize = useEdgeResize({
    edge: "right",
    width,
    enabled,
    clampWidth: (requested) => {
      "worklet";
      return Math.min(requested, maximum);
    },
    onResize,
  });
  return (
    <View>
      <ResizableDockFrame docked resize={resize} resizeHandleTestID="handle">
        <View testID="content" style={FILL} />
      </ResizableDockFrame>
      {resize.pressed ? <View testID="held" /> : null}
    </View>
  );
}

async function render(props: PanelProps, onRender?: React.ProfilerOnRenderCallback) {
  const tree = <Panel {...props} />;
  await act(async () =>
    root.render(
      onRender ? (
        <Profiler id="edge-panel" onRender={onRender}>
          {tree}
        </Profiler>
      ) : (
        tree
      ),
    ),
  );
}

function contentWidth(): number {
  const content = host.querySelector('[data-testid="content"]');
  if (!content) throw new Error("Nothing rendered as content");
  return content.getBoundingClientRect().width;
}

/** Whether the handle reports being held. */
function isHeld(): boolean {
  return host.querySelector('[data-testid="held"]') !== null;
}

/** Presses the handle and drags the panel's right edge to `x`. */
async function dragTo(x: number) {
  // The web pointer strip sits in the overlay plane, above the app host.
  const handle = document.querySelector('[data-testid="handle"]');
  if (!handle) throw new Error("Nothing rendered as handle");
  // Just inside the edge it moves, so the width follows the pointer by the same 2px throughout.
  const from = handle.getBoundingClientRect().right - 2;
  await mouse("mouseMoved", from, POINTER_Y, 0);
  await mouse("mousePressed", from, POINTER_Y);
  // The first move past the threshold starts the pan; the panel follows from the next one.
  await mouse("mouseMoved", from + 10, POINTER_Y);
  await mouse("mouseMoved", x, POINTER_Y);
}

it("follows the pointer and reports the width once, however the clamp is memoized", async () => {
  const onResize = vi.fn();
  await render({ width: 200, maximum: 400, onResize });

  await dragTo(300);
  await expect.poll(contentWidth).toBeCloseTo(302, -1);
  await mouse("mouseReleased", 300, POINTER_Y);

  await expect.poll(() => onResize.mock.calls.length).toBe(1);
  expect(onResize.mock.calls[0]?.[0]).toBeCloseTo(302, -1);
});

it("ignores tiny clicks below the activation threshold", async () => {
  const onResize = vi.fn();
  await render({ width: 200, maximum: 400, onResize });

  // The web pointer strip sits in the overlay plane, above the app host.
  const handle = document.querySelector('[data-testid="handle"]')!;
  const from = handle.getBoundingClientRect().right - 2;
  await mouse("mouseMoved", from, POINTER_Y, 0);
  await mouse("mousePressed", from, POINTER_Y);
  await mouse("mouseMoved", from + 2, POINTER_Y);
  await mouse("mouseReleased", from + 2, POINTER_Y);
  await expect.poll(isHeld).toBe(false);
  expect(contentWidth()).toBe(200);
  expect(onResize).not.toHaveBeenCalled();
});

it("commits zero React renders during drag moves", async () => {
  const onCommit = vi.fn();
  const onResize = vi.fn();
  await render({ width: 200, maximum: 400, onResize }, onCommit);

  // The web pointer strip and its highlight sit in the overlay plane, above the app host.
  const handle = document.querySelector('[data-testid="handle"]')!;
  const highlight = document.querySelector('[data-testid="handle-highlight"]')!;
  const from = handle.getBoundingClientRect().right - 2;
  // Let the 100ms hover-highlight timer complete before pressing so it cannot fire mid-drag.
  await mouse("mouseMoved", from, POINTER_Y, 0);
  await expect.poll(() => getComputedStyle(highlight).opacity).toBe("0.25");
  await mouse("mousePressed", from, POINTER_Y);
  await mouse("mouseMoved", from + 8, POINTER_Y);
  await mouse("mouseMoved", from + 16, POINTER_Y);
  await expect.poll(contentWidth).toBeCloseTo(216, -1);
  onCommit.mockClear();

  for (const x of [222, 228, 234, 240]) {
    await mouse("mouseMoved", x, POINTER_Y);
    await expect.poll(contentWidth).toBeCloseTo(x + 2, -1);
  }
  expect(onCommit).not.toHaveBeenCalled();
  await mouse("mouseReleased", 240, POINTER_Y);
  await expect.poll(() => onResize.mock.calls.length).toBe(1);
});

it("drops a drag whose panel was given another width while it was held", async () => {
  const onResize = vi.fn();
  await render({ width: 200, maximum: 400, onResize });
  await dragTo(300);
  await expect.poll(contentWidth).toBeCloseTo(302, -1);
  await expect.poll(isHeld).toBe(true);

  await render({ width: 250, maximum: 400, onResize });
  await expect.poll(contentWidth).toBe(250);
  await mouse("mouseMoved", 320, POINTER_Y);
  await mouse("mouseReleased", 320, POINTER_Y);

  // The release has reached the handle, and with it anything the drag was going to write.
  await expect.poll(isHeld).toBe(false);
  expect(contentWidth()).toBe(250);
  expect(onResize).not.toHaveBeenCalled();
});

it("writes a width inside the limit that applies at release", async () => {
  const onResize = vi.fn();
  await render({ width: 200, maximum: 400, onResize });
  await dragTo(360);
  await expect.poll(contentWidth).toBeCloseTo(362, -1);

  await render({ width: 200, maximum: 300, onResize });
  await mouse("mouseReleased", 360, POINTER_Y);

  await expect.poll(() => onResize.mock.calls).toEqual([[300]]);
});

/** What a held handle leaves on screen: its highlight and the page's cursor. */
function heldFeedback() {
  const highlight = document.querySelector('[data-testid="handle-highlight"]');
  if (!highlight) throw new Error("Nothing rendered as highlight");
  return { highlight: getComputedStyle(highlight).opacity, cursor: document.body.style.cursor };
}

it("lets go of a drag when resizing is disabled while the handle is held", async () => {
  const onResize = vi.fn();
  await render({ width: 200, maximum: 400, onResize });
  await dragTo(300);
  await expect.poll(heldFeedback).toEqual({ highlight: "0.25", cursor: "col-resize" });

  // A shortcut hides the panel while the button is still down.
  await render({ width: 200, maximum: 400, onResize, enabled: false });
  await render({ width: 200, maximum: 400, onResize });

  await expect.poll(heldFeedback).toEqual({ highlight: "0", cursor: "" });
  expect(isHeld()).toBe(false);
  expect(contentWidth()).toBe(200);

  await mouse("mouseReleased", 300, POINTER_Y);
  expect(onResize).not.toHaveBeenCalled();
});

it("gives the page its cursor back when the panel unmounts while the handle is held", async () => {
  await render({ width: 200, maximum: 400, onResize: vi.fn() });
  await dragTo(300);
  await expect.poll(() => document.body.style.cursor).toBe("col-resize");

  await act(async () => root.render(null));

  expect(document.body.style.cursor).toBe("");
  await mouse("mouseReleased", 300, POINTER_Y);
});
