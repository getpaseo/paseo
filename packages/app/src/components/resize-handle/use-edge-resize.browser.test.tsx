import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cdp, page } from "vitest/browser";
import { ResizableDockFrame } from "@/shell-layout/resizable-dock-frame";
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

/** A panel whose clamp is a new function on every render, as an inline worklet would be. */
function Panel({
  width,
  maximum,
  onResize,
}: {
  width: number;
  maximum: number;
  onResize: (width: number) => void;
}) {
  const resize = useEdgeResize({
    edge: "right",
    width,
    enabled: true,
    clampWidth: (requested) => {
      "worklet";
      return Math.min(requested, maximum);
    },
    onResize,
  });
  return (
    <View>
      <ResizableDockFrame width={width} docked resize={resize} resizeHandleTestID="handle">
        <View testID="content" style={FILL} />
      </ResizableDockFrame>
    </View>
  );
}

async function render(props: {
  width: number;
  maximum: number;
  onResize: (width: number) => void;
}) {
  await act(async () => root.render(<Panel {...props} />));
}

function contentWidth(): number {
  const content = host.querySelector('[data-testid="content"]');
  if (!content) throw new Error("Nothing rendered as content");
  return content.getBoundingClientRect().width;
}

async function mouse(type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number) {
  const frame = window.frameElement?.getBoundingClientRect();
  const scaleX = frame ? frame.width / window.innerWidth : 1;
  const scaleY = frame ? frame.height / window.innerHeight : 1;
  await cdp().send("Input.dispatchMouseEvent", {
    type,
    x: Math.round((frame?.left ?? 0) + x * scaleX),
    y: Math.round((frame?.top ?? 0) + 100 * scaleY),
    button: "left",
    buttons: type === "mouseReleased" ? 0 : 1,
    clickCount: 1,
  });
}

/** Presses the handle and drags the panel's right edge to `x`. */
async function dragTo(x: number) {
  const handle = host.querySelector('[data-testid="handle"]');
  if (!handle) throw new Error("Nothing rendered as handle");
  const from = handle.getBoundingClientRect().left + 2;
  await mouse("mouseMoved", from);
  await mouse("mousePressed", from);
  // The first move past the threshold starts the pan; the panel follows from the next one.
  await mouse("mouseMoved", from + 10);
  await mouse("mouseMoved", x);
}

it("follows the pointer and reports the width once, however the clamp is memoized", async () => {
  const onResize = vi.fn();
  await render({ width: 200, maximum: 400, onResize });

  await dragTo(300);
  await expect.poll(contentWidth).toBeCloseTo(302, -1);
  await mouse("mouseReleased", 300);

  await expect.poll(() => onResize.mock.calls.length).toBe(1);
  expect(onResize.mock.calls[0]?.[0]).toBeCloseTo(302, -1);
});

it("drops a drag whose panel was given another width while it was held", async () => {
  const onResize = vi.fn();
  await render({ width: 200, maximum: 400, onResize });
  await dragTo(300);
  await expect.poll(contentWidth).toBeCloseTo(302, -1);

  await render({ width: 250, maximum: 400, onResize });
  await expect.poll(contentWidth).toBe(250);
  await mouse("mouseMoved", 320);
  await mouse("mouseReleased", 320);

  await act(async () => {
    await new Promise(requestAnimationFrame);
  });
  expect(contentWidth()).toBe(250);
  expect(onResize).not.toHaveBeenCalled();
});

it("writes a width inside the limit that applies at release", async () => {
  const onResize = vi.fn();
  await render({ width: 200, maximum: 400, onResize });
  await dragTo(360);
  await expect.poll(contentWidth).toBeCloseTo(362, -1);

  await render({ width: 200, maximum: 300, onResize });
  await mouse("mouseReleased", 360);

  await expect.poll(() => onResize.mock.calls).toEqual([[300]]);
});
