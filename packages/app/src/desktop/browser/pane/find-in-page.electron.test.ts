import { describe, expect, test, vi } from "vitest";
import {
  BrowserFindInPageController,
  isBrowserFindStepShortcut,
  type FindInPageOptions,
  type FindInPageWebview,
} from "./find-in-page.electron";

function createFakeWebview() {
  let nextRequestId = 1;
  const findCalls: Array<{ text: string; options: FindInPageOptions | undefined }> = [];
  const stopCalls: string[] = [];
  const webview: FindInPageWebview = {
    findInPage: vi.fn((text: string, options?: FindInPageOptions) => {
      findCalls.push({ text, options });
      return nextRequestId++;
    }),
    stopFindInPage: vi.fn((action) => {
      stopCalls.push(action);
    }),
  };
  return { webview, findCalls, stopCalls };
}

describe("BrowserFindInPageController", () => {
  test("starts a new find session on query change and tracks matching requestId updates", () => {
    const { webview, findCalls } = createFakeWebview();
    const controller = new BrowserFindInPageController(() => webview);

    controller.open();
    controller.setQuery("paseo");

    expect(findCalls).toEqual([{ text: "paseo", options: { forward: true, findNext: true } }]);

    // Stale requestId is ignored.
    controller.handleFoundInPage({
      requestId: 99,
      activeMatchOrdinal: 1,
      matches: 5,
      finalUpdate: true,
    });
    expect(controller.getSnapshot().hasResult).toBe(false);

    // Matching requestId updates match counts.
    controller.handleFoundInPage({
      requestId: 1,
      activeMatchOrdinal: 2,
      matches: 7,
      finalUpdate: true,
    });
    expect(controller.getSnapshot()).toEqual({
      open: true,
      query: "paseo",
      activeMatchOrdinal: 2,
      matches: 7,
      hasResult: true,
    });
  });

  test("steps forward and backward with findNext: false within an active session", () => {
    const { webview, findCalls } = createFakeWebview();
    const controller = new BrowserFindInPageController(() => webview);

    controller.open();
    controller.setQuery("agent");
    controller.findNext();
    controller.findPrevious();

    expect(findCalls).toEqual([
      { text: "agent", options: { forward: true, findNext: true } },
      { text: "agent", options: { forward: true, findNext: false } },
      { text: "agent", options: { forward: false, findNext: false } },
    ]);
  });

  test("clears webview highlights without calling findInPage on empty query", () => {
    const { webview, findCalls, stopCalls } = createFakeWebview();
    const controller = new BrowserFindInPageController(() => webview);

    controller.open();
    controller.setQuery("hello");
    controller.setQuery("");

    expect(findCalls).toHaveLength(1);
    expect(stopCalls).toEqual(["clearSelection"]);
    expect(controller.getSnapshot()).toEqual({
      open: true,
      query: "",
      activeMatchOrdinal: 0,
      matches: 0,
      hasResult: false,
    });
  });

  test("retains query on close and re-runs find when reopened or stepped", () => {
    const { webview, findCalls, stopCalls } = createFakeWebview();
    const controller = new BrowserFindInPageController(() => webview);

    controller.open();
    controller.setQuery("search");
    controller.close();

    expect(stopCalls).toEqual(["clearSelection"]);
    expect(controller.getSnapshot()).toEqual({
      open: false,
      query: "search",
      activeMatchOrdinal: 0,
      matches: 0,
      hasResult: false,
    });

    controller.findNext();
    expect(controller.getSnapshot().open).toBe(true);
    expect(findCalls[1]).toEqual({ text: "search", options: { forward: true, findNext: true } });
  });

  test("resets stale match results on navigation", () => {
    const { webview, findCalls } = createFakeWebview();
    const controller = new BrowserFindInPageController(() => webview);

    controller.open();
    controller.setQuery("token");
    controller.handleFoundInPage({
      requestId: 1,
      activeMatchOrdinal: 1,
      matches: 3,
      finalUpdate: true,
    });

    controller.handleNavigate();
    expect(controller.getSnapshot()).toEqual({
      open: true,
      query: "token",
      activeMatchOrdinal: 0,
      matches: 0,
      hasResult: false,
    });

    // Next step after navigation starts a fresh search session.
    controller.findNext();
    expect(findCalls[1]).toEqual({ text: "token", options: { forward: true, findNext: true } });
  });
});

describe("isBrowserFindStepShortcut", () => {
  test("matches Cmd+G / Cmd+Shift+G on macOS and Ctrl+G / Ctrl+Shift+G elsewhere", () => {
    const base = { key: "g", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };
    expect(isBrowserFindStepShortcut({ ...base, metaKey: true }, { isMac: true })).toBe("next");
    expect(
      isBrowserFindStepShortcut({ ...base, metaKey: true, shiftKey: true }, { isMac: true }),
    ).toBe("previous");
    expect(isBrowserFindStepShortcut({ ...base, ctrlKey: true }, { isMac: true })).toBeNull();
    expect(isBrowserFindStepShortcut({ ...base, ctrlKey: true }, { isMac: false })).toBe("next");
    expect(
      isBrowserFindStepShortcut({ ...base, ctrlKey: true, shiftKey: true }, { isMac: false }),
    ).toBe("previous");
    expect(isBrowserFindStepShortcut({ ...base, metaKey: true }, { isMac: false })).toBeNull();
  });
});
