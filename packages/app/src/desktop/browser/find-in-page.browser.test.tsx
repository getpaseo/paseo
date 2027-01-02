import { afterEach, describe, expect, it } from "vitest";
import {
  clearResidentBrowserWebviewsForTests,
  ensureResidentBrowserWebview,
  removeResidentBrowserWebview,
  startBrowserFind,
  stopBrowserFind,
  subscribeBrowserFind,
  type BrowserFindState,
  type BrowserWebviewProfileHost,
} from "./resident-webviews";

const profileHost: BrowserWebviewProfileHost = {
  registerAttachedBrowser: async () => {},
};

interface FakeWebviewGuest {
  findCalls: Array<{ text: string; options?: { forward?: boolean; findNext?: boolean } }>;
  stopCalls: Array<string | undefined>;
  emitFoundInPage(state: BrowserFindState): void;
}

function ensureBrowserWithFakeGuest(
  browserId: string,
  matchCount: number,
): { webview: HTMLElement; guest: FakeWebviewGuest } {
  const webview = ensureResidentBrowserWebview({
    browserId,
    serverId: "server-a",
    workspaceId: "workspace-a",
    url: "https://example.com",
    partition: "persist:paseo-browser",
    profileHost,
  });
  if (!webview) {
    throw new Error("Expected resident webview");
  }
  const guest: FakeWebviewGuest = {
    findCalls: [],
    stopCalls: [],
    emitFoundInPage(state) {
      const event = new Event("found-in-page") as Event & { result: BrowserFindState };
      event.result = state;
      webview.dispatchEvent(event);
    },
  };
  Object.assign(webview, {
    findInPage: (text: string, options?: { forward?: boolean; findNext?: boolean }) => {
      guest.findCalls.push({ text, options });
      guest.emitFoundInPage({ activeMatchOrdinal: 1, matches: matchCount });
      return guest.findCalls.length;
    },
    stopFindInPage: (action?: string) => {
      guest.stopCalls.push(action);
    },
  });
  return { webview, guest };
}

describe("find-in-page per pane", () => {
  afterEach(() => {
    clearResidentBrowserWebviewsForTests();
  });

  it("findInPage reports current/total for the pane webview only", () => {
    ensureBrowserWithFakeGuest("browser-a", 3);
    ensureBrowserWithFakeGuest("browser-b", 7);
    const statesA: BrowserFindState[] = [];
    const statesB: BrowserFindState[] = [];
    subscribeBrowserFind("browser-a", (state) => statesA.push(state));
    subscribeBrowserFind("browser-b", (state) => statesB.push(state));

    expect(startBrowserFind("browser-a", "alpha")).toBe(1);

    expect(statesA).toEqual([{ activeMatchOrdinal: 1, matches: 3 }]);
    expect(statesB).toEqual([]);
  });

  it("shows 0/0 without crashing when nothing matches", () => {
    ensureBrowserWithFakeGuest("browser-a", 0);
    const states: BrowserFindState[] = [];
    subscribeBrowserFind("browser-a", (state) => states.push(state));

    startBrowserFind("browser-a", "missing");

    expect(states).toEqual([{ activeMatchOrdinal: 0, matches: 0 }]);
  });

  it("empty query clears highlighting instead of searching", () => {
    const { guest } = ensureBrowserWithFakeGuest("browser-a", 3);

    expect(startBrowserFind("browser-a", "  ")).toBeNull();
    expect(guest.stopCalls).toEqual(["clearSelection"]);
    expect(guest.findCalls).toEqual([]);
  });

  it("pane switch mid-find keeps per-pane state", () => {
    const browserA = ensureBrowserWithFakeGuest("browser-a", 2);
    const browserB = ensureBrowserWithFakeGuest("browser-b", 5);
    const statesA: BrowserFindState[] = [];
    const statesB: BrowserFindState[] = [];
    subscribeBrowserFind("browser-a", (state) => statesA.push(state));
    subscribeBrowserFind("browser-b", (state) => statesB.push(state));

    // Typed queries begin a new Electron finding session (findNext:true);
    // next/previous are follow-ups (findNext:false) within the session.
    startBrowserFind("browser-a", "alpha", { forward: true, findNext: true });
    startBrowserFind("browser-b", "beta", { forward: true, findNext: true });
    startBrowserFind("browser-b", "beta", { forward: true, findNext: false });
    startBrowserFind("browser-b", "beta", { forward: false, findNext: false });
    stopBrowserFind("browser-a");

    expect(statesA).toEqual([{ activeMatchOrdinal: 1, matches: 2 }]);
    expect(statesB).toEqual([
      { activeMatchOrdinal: 1, matches: 5 },
      { activeMatchOrdinal: 1, matches: 5 },
      { activeMatchOrdinal: 1, matches: 5 },
    ]);
    expect(browserA.guest.findCalls).toEqual([
      { text: "alpha", options: { forward: true, findNext: true } },
    ]);
    expect(browserB.guest.findCalls).toEqual([
      { text: "beta", options: { forward: true, findNext: true } },
      { text: "beta", options: { forward: true, findNext: false } },
      { text: "beta", options: { forward: false, findNext: false } },
    ]);
    expect(browserA.guest.stopCalls).toEqual(["clearSelection"]);
    expect(browserB.guest.stopCalls).toEqual([]);
  });

  it("fails safe when the webview is replaced underneath an open find bar", () => {
    ensureBrowserWithFakeGuest("browser-a", 3);
    const states: BrowserFindState[] = [];
    subscribeBrowserFind("browser-a", (state) => states.push(state));
    startBrowserFind("browser-a", "alpha");

    removeResidentBrowserWebview("browser-a");

    expect(startBrowserFind("browser-a", "alpha")).toBeNull();
    expect(() => stopBrowserFind("browser-a")).not.toThrow();
    expect(states).toEqual([{ activeMatchOrdinal: 1, matches: 3 }]);
  });
});
