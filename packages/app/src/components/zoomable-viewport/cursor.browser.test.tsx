import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ZoomableViewport } from "./index.web";

function nextFrame(): Promise<number> {
  return new Promise((resolve) => requestAnimationFrame(resolve));
}

async function settle() {
  await act(async () => {
    await nextFrame();
    await nextFrame();
  });
}

function canvas(): HTMLElement {
  const element = document.querySelector<HTMLElement>('[data-testid="viewport-canvas"]');
  if (!element) throw new Error("canvas not rendered");
  return element;
}

function cursor(): string {
  return getComputedStyle(canvas()).cursor;
}

async function wheelZoomIn() {
  const bounds = canvas().getBoundingClientRect();
  await act(async () => {
    canvas().dispatchEvent(
      new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        deltaY: -100,
        clientX: bounds.left + bounds.width / 2,
        clientY: bounds.top + bounds.height / 2,
      }),
    );
  });
  await settle();
}

const CONTENT_SIZE = { width: 1600, height: 1000 };
const VIEWPORT_STYLE = { flex: 1 };
const FILL_STYLE = { width: "100%", height: "100%", background: "#3a7" };

describe("ZoomableViewport cursor", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    host.style.cssText = "position:fixed;left:0;top:0;width:800px;height:600px;display:flex;";
    document.body.appendChild(host);
    root = createRoot(host);
  });

  async function renderViewport(contentSize = CONTENT_SIZE, fit?: { padding: number }) {
    await act(async () => {
      root.render(
        <ZoomableViewport
          contentSize={contentSize}
          fit={fit}
          style={VIEWPORT_STYLE}
          testID="viewport"
          wheelActivation="always"
        >
          <div style={FILL_STYLE} />
        </ZoomableViewport>,
      );
    });
    await settle();
  }

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("shows grab only once the zoomed image overflows the viewport", async () => {
    await renderViewport(CONTENT_SIZE, { padding: 100 });

    // Fitted to 600x375 inside 800x600.
    expect(cursor()).toBe("default");

    await wheelZoomIn(); // 125%: 750x469, still fits.
    expect(cursor()).toBe("default");

    await wheelZoomIn(); // ~156%: 938x586, overflows width.
    expect(cursor()).toBe("grab");
  });

  it("keeps the cursor at default when an unpadded image fits at 100%", async () => {
    await renderViewport({ width: 1060, height: 600 });
    expect(cursor()).toBe("default");

    await wheelZoomIn();
    expect(cursor()).toBe("grab");
  });
});
