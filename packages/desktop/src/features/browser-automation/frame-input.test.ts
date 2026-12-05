import { createContext, Script } from "node:vm";
import { describe, expect, test } from "vitest";

import { resolveFocusedFrameTarget } from "./frame-input.js";
import type { FrameHost } from "./frame-sessions.js";
import { FRAME_OWNERS_KEY, type ChildFrame } from "./frames.js";

interface FakeElement {
  tagName: string;
  shadowRoot?: { activeElement: FakeElement | null } | null;
}

/**
 * A document whose scripts run for real in its own realm, with its owner record. `hasFocus` is
 * what document.hasFocus() reports: true in the frame that holds focus and each frame above it.
 */
function documentWith(
  activeElement: FakeElement,
  owners: Array<[number, FakeElement]> = [],
  hasFocus = false,
) {
  const window: Record<string, unknown> = {};
  const context = createContext({ window, document: { activeElement, hasFocus: () => hasFocus } });
  const PageMap = new Script("Map").runInContext(context) as MapConstructor;
  window[FRAME_OWNERS_KEY] = new PageMap(owners);
  return {
    executeJavaScript: async (code: string) => new Script(code).runInContext(context),
  };
}

function iframe(): FakeElement {
  return { tagName: "IFRAME" };
}

// A custom element whose open shadow root holds focus on `inner`.
function shadowHost(inner: FakeElement): FakeElement {
  return { tagName: "CHECKOUT-WIDGET", shadowRoot: { activeElement: inner } };
}

// A custom element whose shadow root is closed: the page cannot see what inside it has focus.
function closedShadowHost(): FakeElement {
  return { tagName: "CHECKOUT-WIDGET", shadowRoot: null };
}

function pageWith(
  main: ReturnType<typeof documentWith>,
  children: Array<{ id: number; document: ReturnType<typeof documentWith> }>,
): FrameHost {
  const frames: ChildFrame[] = children.map(({ id, document }) => ({
    id,
    parentId: null,
    isOutOfProcess: true,
    executeJavaScript: document.executeJavaScript,
  }));
  return { executeJavaScript: main.executeJavaScript, getChildFrames: () => frames };
}

describe("resolveFocusedFrameTarget", () => {
  test("follows focus through nested open shadow roots to an out-of-process frame", async () => {
    const payment = iframe();
    const page = pageWith(documentWith(shadowHost(shadowHost(payment)), [[7, payment]]), [
      { id: 7, document: documentWith({ tagName: "INPUT" }) },
    ]);

    const target = await resolveFocusedFrameTarget(page);

    expect(target?.frames.map((frame) => ("id" in frame ? frame.id : "page"))).toEqual([7, "page"]);
    expect(target?.inputRootLevel).toBe(0);
  });

  test("routes to the page when the page holds focus", async () => {
    const page = pageWith(documentWith(shadowHost({ tagName: "INPUT" })), [
      { id: 7, document: documentWith({ tagName: "INPUT" }) },
    ]);

    const target = await resolveFocusedFrameTarget(page);

    expect(target?.frames).toHaveLength(1);
    expect(target?.inputRootLevel).toBe(0);
  });

  test("finds an out-of-process frame inside a closed shadow root by the focus it reports", async () => {
    const page = pageWith(documentWith(closedShadowHost()), [
      { id: 7, document: documentWith({ tagName: "INPUT" }, [], true) },
      { id: 8, document: documentWith({ tagName: "INPUT" }) },
    ]);

    const target = await resolveFocusedFrameTarget(page);

    expect(target?.frames.map((frame) => ("id" in frame ? frame.id : "page"))).toEqual([7, "page"]);
    expect(target?.inputRootLevel).toBe(0);
  });

  test("cannot tell where focus is when two child frames report it", async () => {
    const page = pageWith(documentWith(closedShadowHost()), [
      { id: 7, document: documentWith({ tagName: "INPUT" }, [], true) },
      { id: 8, document: documentWith({ tagName: "INPUT" }, [], true) },
    ]);

    await expect(resolveFocusedFrameTarget(page)).resolves.toBeNull();
  });

  test("cannot tell where focus is when the focused <iframe> names no frame", async () => {
    const page = pageWith(documentWith(shadowHost(iframe())), [
      { id: 7, document: documentWith({ tagName: "INPUT" }) },
    ]);

    await expect(resolveFocusedFrameTarget(page)).resolves.toBeNull();
  });
});
