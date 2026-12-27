import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyInactiveBrowserWebviewViewport,
  type BrowserWebviewProfileHost,
  clearResidentBrowserWebviewsForTests,
  ensureResidentBrowserWebview,
  getResidentBrowserWebview,
  prepareBrowserWebview,
  presentBrowserWebview,
  rememberBrowserWebviewSize,
  releaseResidentBrowserWebview,
  removeResidentBrowserWebview,
  resizeResidentBrowserWebview,
  suspendBrowserSurfacePointerEvents,
  takeResidentBrowserWebview,
  waitForGuestViewport,
} from "./resident-webviews";
import {
  setCommandCenterFocusRestoreElement,
  takeCommandCenterFocusRestoreElement,
} from "../../utils/command-center-focus-restore";
import {
  startSurfaceFrameProbe,
  summarizeSurfaceSwitchSamples,
} from "../../../../desktop/src/features/browser-surface-bench";

const RESIDENT_HOST_ID = "paseo-browser-resident-webviews";
const attachedBrowsers: Array<{
  browserId: string;
  serverId: string;
  workspaceId: string;
  partition: string;
  webContentsId: number;
}> = [];
const profileHost: BrowserWebviewProfileHost = {
  registerAttachedBrowser: async (input) => {
    attachedBrowsers.push(input);
  },
};

function ensureTestBrowser(input: {
  browserId: string;
  serverId?: string;
  workspaceId: string;
  url: string;
}): HTMLElement | null {
  return ensureResidentBrowserWebview({
    partition: "persist:paseo-browser",
    serverId: "server-a",
    ...input,
    profileHost,
  });
}

function prepareTestBrowser(
  webview: HTMLElement,
  input: { browserId: string; serverId?: string; workspaceId: string; initialUrl?: string | null },
): void {
  prepareBrowserWebview(webview, {
    partition: "persist:paseo-browser",
    serverId: "server-a",
    ...input,
    profileHost,
  });
}

function presentTestBrowser(browserId: string): { surface: HTMLElement; present: () => void } {
  const webview = ensureTestBrowser({
    browserId,
    workspaceId: "workspace-drag",
    url: "https://example.com",
  });
  const anchor = document.createElement("div");
  Object.defineProperty(anchor, "getBoundingClientRect", {
    value: () => ({ left: 40, top: 60, width: 640, height: 480 }),
  });
  if (!webview?.parentElement) {
    throw new Error("Expected resident browser surface");
  }
  const present = () =>
    presentBrowserWebview(browserId, webview, anchor, anchor, { mode: "responsive" });
  present();
  return { surface: webview.parentElement, present };
}

function residentHost(): HTMLElement {
  const host = document.getElementById(RESIDENT_HOST_ID);
  if (!host) {
    throw new Error("Expected resident browser host");
  }
  return host;
}

function expectPermanentHostParking(host: HTMLElement): void {
  expect(host.style.position).toBe("fixed");
  expect(host.style.left).toBe("0px");
  expect(host.style.top).toBe("0px");
  expect(host.style.width).toBe("100vw");
  expect(host.style.height).toBe("100vh");
  expect(host.style.overflow).toBe("visible");
  expect(host.style.opacity).toBe("1");
  expect(host.style.pointerEvents).toBe("none");
  expect(host.style.display).toBe("block");
  expect(host.style.zIndex).toBe("0");
}

function expectParkedSurface(surface: HTMLElement): void {
  expect(surface.getAttribute("aria-hidden")).toBe("true");
  expect(surface.hasAttribute("inert")).toBe(true);
  expect(surface.getAttribute("tabindex")).toBe("-1");
  expect(surface.style.position).toBe("fixed");
  expect(surface.style.left).toBe("0px");
  expect(surface.style.top).toBe("0px");
  expect(surface.style.width).toBe("1px");
  expect(surface.style.height).toBe("1px");
  expect(surface.style.overflow).toBe("hidden");
  expect(surface.style.opacity).toBe("1");
  expect(surface.style.pointerEvents).toBe("none");
  expect(surface.style.display).toBe("block");
  expect(surface.style.visibility).toBe("visible");
  expect(surface.style.transform).toBe("");
}

function expectResidentWebviewParking(webview: HTMLElement): void {
  expect(webview.style.display).toBe("inline-flex");
  expect(webview.style.flex).toBe("0 0 auto");
  expect(webview.style.width).toBe("1280px");
  expect(webview.style.height).toBe("800px");
  expect(webview.style.position).toBe("absolute");
  expect(webview.style.left).toBe("0px");
  expect(webview.style.top).toBe("0px");
  expect(webview.style.zIndex).toBe("0");
}

describe("resident browser webviews", () => {
  beforeEach(() => {
    attachedBrowsers.length = 0;
  });

  afterEach(() => {
    clearResidentBrowserWebviewsForTests();
  });

  it("parks a browser webview in the permanent paintable 1x1 host", () => {
    const visibleHost = document.createElement("div");
    const webview = document.createElement("webview");
    visibleHost.appendChild(webview);
    document.body.appendChild(visibleHost);

    releaseResidentBrowserWebview("browser-a", webview);

    const host = residentHost();
    expect(visibleHost.children).toHaveLength(0);
    const surface = host.firstElementChild as HTMLElement;
    expect(Array.from(surface.children)).toEqual([webview]);
    expect(webview.isConnected).toBe(true);
    expectPermanentHostParking(host);
    expectParkedSurface(surface);
    expectResidentWebviewParking(webview);
  });

  it("presents and parks a browser without changing its webview parent", () => {
    const webview = ensureTestBrowser({
      browserId: "browser-stable-parent",
      workspaceId: "workspace-stable-parent",
      url: "https://example.com",
    });
    const anchor = document.createElement("div");
    const clip = document.createElement("div");
    Object.defineProperty(anchor, "getBoundingClientRect", {
      value: () => ({ left: 40, top: 60, width: 640, height: 480 }),
    });
    Object.defineProperty(clip, "getBoundingClientRect", {
      value: () => ({ left: 40, top: 60, width: 640, height: 480 }),
    });
    if (!webview?.parentElement) {
      throw new Error("Expected resident browser surface");
    }
    const permanentParent = webview.parentElement;

    presentBrowserWebview("browser-stable-parent", webview, anchor, clip, {
      mode: "responsive",
    });
    expect(webview.parentElement).toBe(permanentParent);
    expect(permanentParent.style.left).toBe("40px");
    expect(permanentParent.style.top).toBe("60px");
    expect(permanentParent.style.width).toBe("640px");
    expect(permanentParent.style.height).toBe("480px");
    expect(permanentParent.style.pointerEvents).toBe("auto");
    expect(permanentParent.getAttribute("aria-hidden")).toBe("false");
    expect(permanentParent.hasAttribute("inert")).toBe(false);
    expect(permanentParent.hasAttribute("tabindex")).toBe(false);
    expect(webview.style.flex).toBe("0 0 auto");
    expect(webview.style.width).toBe("640px");
    expect(webview.style.height).toBe("480px");

    releaseResidentBrowserWebview("browser-stable-parent", webview);
    expect(webview.parentElement).toBe(permanentParent);
    expectParkedSurface(permanentParent);

    presentBrowserWebview("browser-stable-parent", webview, anchor, clip, {
      mode: "responsive",
    });
    expect(webview.parentElement).toBe(permanentParent);
  });

  it("clips an oversized fixed viewport to its pane without resizing the webview", () => {
    const webview = ensureTestBrowser({
      browserId: "browser-oversized",
      workspaceId: "workspace-oversized",
      url: "https://example.com",
    });
    if (!webview?.parentElement) {
      throw new Error("Expected resident browser surface");
    }
    const anchor = document.createElement("div");
    const clip = document.createElement("div");
    Object.defineProperty(anchor, "getBoundingClientRect", {
      value: () => ({ left: -800, top: -300, width: 2560, height: 1440 }),
    });
    Object.defineProperty(clip, "getBoundingClientRect", {
      value: () => ({ left: 100, top: 150, width: 800, height: 600 }),
    });

    presentBrowserWebview("browser-oversized", webview, anchor, clip, {
      mode: "fixed",
      width: 2560,
      height: 1440,
    });

    expect(webview.parentElement.style.left).toBe("100px");
    expect(webview.parentElement.style.top).toBe("150px");
    expect(webview.parentElement.style.width).toBe("800px");
    expect(webview.parentElement.style.height).toBe("600px");
    expect(webview.style.left).toBe("-900px");
    expect(webview.style.top).toBe("-450px");
    expect(webview.style.width).toBe("2560px");
    expect(webview.style.height).toBe("1440px");

    resizeResidentBrowserWebview({ browserId: "browser-oversized", width: 2560, height: 1440 });

    expect(webview.style.left).toBe("-900px");
    expect(webview.style.top).toBe("-450px");
    expect(webview.parentElement.style.width).toBe("800px");
    expect(webview.parentElement.style.height).toBe("600px");
  });

  it("uses a browser user agent without Electron or Paseo tokens", () => {
    const userAgent = vi
      .spyOn(navigator, "userAgent", "get")
      .mockReturnValue(
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Paseo/0.20.3 Electron/44.2.0",
      );
    const webview = document.createElement("webview");

    try {
      prepareTestBrowser(webview, {
        browserId: "browser-user-agent",
        workspaceId: "workspace-user-agent",
        initialUrl: "https://example.com",
      });

      expect(webview.getAttribute("useragent")).toBe(
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
      );
    } finally {
      userAgent.mockRestore();
    }
  });

  it("creates a resident webview for an agent-created unfocused tab", () => {
    const webview = ensureTestBrowser({
      browserId: "browser-agent",
      workspaceId: "workspace-agent",
      url: "https://example.com",
    });

    expect(webview).not.toBeNull();
    expect(webview?.isConnected).toBe(true);
    expect(webview?.getAttribute("data-paseo-browser-id")).toBe("browser-agent");
    expect(webview?.getAttribute("partition")).toBe("persist:paseo-browser");
    expect((webview as HTMLUnknownElement & { src?: string })?.src).toContain(
      "https://example.com",
    );
    expectPermanentHostParking(residentHost());
    expectResidentWebviewParking(webview as HTMLElement);
  });

  it("reuses a resident browser on the same partition and replaces it when the partition changes", () => {
    const input = {
      browserId: "first",
      serverId: "server-a",
      workspaceId: "workspace",
      url: "about:blank",
      profileHost,
    };
    const first = ensureTestBrowser(input);
    expect(ensureResidentBrowserWebview({ ...input, partition: "persist:paseo-browser" })).toBe(
      first,
    );
    const partition = "persist:paseo-profile-work";
    const replaced = ensureResidentBrowserWebview({ ...input, partition });
    expect(replaced).not.toBe(first);
    expect(first?.isConnected).toBe(false);
    expect(replaced?.getAttribute("partition")).toBe(partition);
  });

  it("registers each attached guest when its ID becomes readable before DOM readiness", async () => {
    const firstWebview = ensureTestBrowser({
      browserId: "browser-first",
      workspaceId: "workspace-a",
      url: "https://example.com/first",
    });
    const secondWebview = ensureTestBrowser({
      browserId: "browser-second",
      workspaceId: "workspace-b",
      url: "https://example.com/second",
    });
    if (!firstWebview || !secondWebview) {
      throw new Error("Expected resident webviews");
    }
    Object.assign(firstWebview, { getWebContentsId: () => 101 });
    const readSecondId = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error(
          "The WebView must be attached to the DOM and the dom-ready event emitted before this method can be called.",
        );
      })
      .mockReturnValue(202);
    Object.assign(secondWebview, { getWebContentsId: readSecondId });

    firstWebview.dispatchEvent(new Event("did-attach"));
    secondWebview.dispatchEvent(new Event("did-attach"));
    expect(attachedBrowsers).toHaveLength(1);
    await vi.waitFor(() => expect(attachedBrowsers).toHaveLength(2));

    expect(firstWebview.getAttribute("partition")).toBe("persist:paseo-browser");
    expect(secondWebview.getAttribute("partition")).toBe("persist:paseo-browser");
    expect(attachedBrowsers).toEqual([
      {
        browserId: "browser-first",
        serverId: "server-a",
        workspaceId: "workspace-a",
        partition: "persist:paseo-browser",
        webContentsId: 101,
      },
      {
        browserId: "browser-second",
        serverId: "server-a",
        workspaceId: "workspace-b",
        partition: "persist:paseo-browser",
        webContentsId: 202,
      },
    ]);
  });

  it("normalizes an existing resident host back to permanent parking", () => {
    const staleHost = document.createElement("div");
    staleHost.id = RESIDENT_HOST_ID;
    staleHost.style.left = "-20000px";
    staleHost.style.width = "1280px";
    staleHost.style.height = "800px";
    staleHost.style.opacity = "0";
    staleHost.style.display = "none";
    document.body.appendChild(staleHost);

    const webview = ensureTestBrowser({
      browserId: "browser-stale-host",
      workspaceId: "workspace-stale-host",
      url: "https://example.com",
    });

    expect(webview).not.toBeNull();
    expectPermanentHostParking(staleHost);
    expectResidentWebviewParking(webview as HTMLElement);
  });

  it("normalizes an existing resident webview and its stale host before reusing them", () => {
    const staleHost = document.createElement("div");
    staleHost.id = RESIDENT_HOST_ID;
    staleHost.style.left = "-20000px";
    staleHost.style.width = "1280px";
    staleHost.style.height = "800px";
    staleHost.style.opacity = "0";
    staleHost.style.display = "none";

    const staleWebview = document.createElement("webview");
    prepareTestBrowser(staleWebview, {
      browserId: "browser-stale-child",
      workspaceId: "workspace-stale-child",
      initialUrl: "https://example.com",
    });
    staleWebview.style.display = "none";
    staleWebview.style.width = "1px";
    staleWebview.style.height = "1px";
    staleWebview.style.position = "fixed";
    staleWebview.style.left = "-20000px";
    staleHost.appendChild(staleWebview);
    document.body.appendChild(staleHost);

    const webview = ensureTestBrowser({
      browserId: "browser-stale-child",
      workspaceId: "workspace-stale-child",
      url: "https://example.com/agent",
    });

    expect(webview).toBe(staleWebview);
    const surface = staleHost.firstElementChild as HTMLElement;
    expect(Array.from(surface.children)).toEqual([staleWebview]);
    expectPermanentHostParking(staleHost);
    expectParkedSurface(surface);
    expectResidentWebviewParking(staleWebview);
  });

  it("parks resident webviews as an overlapping stack", () => {
    const firstWebview = ensureTestBrowser({
      browserId: "browser-first",
      workspaceId: "workspace-stack",
      url: "https://example.com/first",
    });
    const secondWebview = ensureTestBrowser({
      browserId: "browser-second",
      workspaceId: "workspace-stack",
      url: "https://example.com/second",
    });

    const host = residentHost();
    expect(firstWebview?.parentElement?.parentElement).toBe(host);
    expect(secondWebview?.parentElement?.parentElement).toBe(host);
    expect(firstWebview?.parentElement).not.toBe(secondWebview?.parentElement);
    expectResidentWebviewParking(firstWebview as HTMLElement);
    expectResidentWebviewParking(secondWebview as HTMLElement);
  });

  it("returns a resident webview without detaching it from its permanent surface", () => {
    const webview = ensureTestBrowser({
      browserId: "browser-visible",
      workspaceId: "workspace-visible",
      url: "https://example.com",
    });

    const permanentParent = webview?.parentElement;
    const visibleWebview = takeResidentBrowserWebview("browser-visible");

    expect(visibleWebview).toBe(webview);
    expect(webview?.parentElement).toBe(permanentParent);
    expect(takeResidentBrowserWebview("browser-visible")).toBe(webview);
  });

  it("applies an exact fixed viewport without a flex width override", () => {
    const webview = document.createElement("webview");
    const anchor = document.createElement("div");
    const clip = document.createElement("div");
    Object.defineProperty(anchor, "getBoundingClientRect", {
      value: () => ({ left: 0, top: 0, width: 640, height: 480 }),
    });
    Object.defineProperty(clip, "getBoundingClientRect", {
      value: () => ({ left: 0, top: 0, width: 640, height: 480 }),
    });

    presentBrowserWebview("browser-fixed", webview, anchor, clip, {
      mode: "fixed",
      width: 640,
      height: 480,
    });

    expect(webview.style.flex).toBe("0 0 auto");
    expect(webview.style.width).toBe("640px");
    expect(webview.style.height).toBe("480px");
  });

  it("parks a browser at its last resolved viewport dimensions", () => {
    const visibleHost = document.createElement("div");
    const webview = document.createElement("webview");
    visibleHost.appendChild(webview);
    document.body.appendChild(visibleHost);
    rememberBrowserWebviewSize({ browserId: "browser-sized", width: 640, height: 480 });

    releaseResidentBrowserWebview("browser-sized", webview);

    expect(webview.style.width).toBe("640px");
    expect(webview.style.height).toBe("480px");
  });

  it("keeps an inactive in-place browser at its last resolved viewport dimensions", () => {
    const webview = document.createElement("webview");
    rememberBrowserWebviewSize({ browserId: "browser-inactive", width: 640, height: 480 });

    applyInactiveBrowserWebviewViewport("browser-inactive", webview, { mode: "responsive" });

    expect(webview.style.flex).toBe("0 0 auto");
    expect(webview.style.width).toBe("640px");
    expect(webview.style.height).toBe("480px");
  });

  it("parks a cold inactive browser at its canonical fixed viewport", () => {
    const webview = document.createElement("webview");

    applyInactiveBrowserWebviewViewport("browser-restored-fixed", webview, {
      mode: "fixed",
      width: 800,
      height: 600,
    });

    expect(webview.style.width).toBe("800px");
    expect(webview.style.height).toBe("600px");
  });

  it("returns an existing visible pane webview instead of creating a resident duplicate", () => {
    const visibleHost = document.createElement("div");
    const visibleWebview = document.createElement("webview");
    prepareTestBrowser(visibleWebview, {
      browserId: "browser-visible-pane",
      workspaceId: "workspace-visible-pane",
      initialUrl: "https://example.com",
    });
    visibleHost.appendChild(visibleWebview);
    document.body.appendChild(visibleHost);

    const webview = ensureTestBrowser({
      browserId: "browser-visible-pane",
      workspaceId: "workspace-visible-pane",
      url: "https://example.com/agent",
    });

    expect(webview).toBe(visibleWebview);
    expect(document.getElementById(RESIDENT_HOST_ID)).toBeNull();
  });

  it("finds the originating browser webview for focus restoration", () => {
    const webview = ensureTestBrowser({
      browserId: "browser-focus",
      workspaceId: "workspace-focus",
      url: "https://example.com",
    });

    setCommandCenterFocusRestoreElement(getResidentBrowserWebview("browser-focus"));

    expect(takeCommandCenterFocusRestoreElement()).toBe(webview);

    expect(getResidentBrowserWebview("browser-missing")).toBeNull();
  });

  it("removes a resident webview when its browser tab closes", () => {
    const webview = ensureTestBrowser({
      browserId: "browser-closed",
      workspaceId: "workspace-closed",
      url: "https://example.com",
    });

    removeResidentBrowserWebview("browser-closed");

    expect(webview?.isConnected).toBe(false);
    expect(takeResidentBrowserWebview("browser-closed")).toBeNull();
  });

  it("keeps browsers presented during a drag from taking the pointer", () => {
    const presented = presentTestBrowser("browser-before-drag");
    const parked = ensureTestBrowser({
      browserId: "browser-parked",
      workspaceId: "workspace-drag",
      url: "https://example.com",
    });

    const release = suspendBrowserSurfacePointerEvents();
    expect(presented.surface.style.pointerEvents).toBe("none");

    // A layout update, and a browser that first appears, both happen mid-drag.
    presented.present();
    const arrived = presentTestBrowser("browser-during-drag");
    expect(presented.surface.style.pointerEvents).toBe("none");
    expect(arrived.surface.style.pointerEvents).toBe("none");

    release();
    expect(presented.surface.style.pointerEvents).toBe("auto");
    expect(arrived.surface.style.pointerEvents).toBe("auto");
    expect(parked?.parentElement?.style.pointerEvents).toBe("none");
  });

  it("returns the pointer only after every holder releases it", () => {
    const { surface } = presentTestBrowser("browser-two-holders");
    const releaseFirst = suspendBrowserSurfacePointerEvents();
    const releaseSecond = suspendBrowserSurfacePointerEvents();

    releaseFirst();
    releaseFirst();
    expect(surface.style.pointerEvents).toBe("none");

    releaseSecond();
    expect(surface.style.pointerEvents).toBe("auto");
  });
});

describe("guest viewport confirmation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    clearResidentBrowserWebviewsForTests();
  });

  function resize(read: () => Promise<boolean>, guestId = () => 42) {
    const browserId = "resizing";
    const webview = ensureTestBrowser({
      browserId,
      workspaceId: "workspace",
      url: "https://example.com",
    });
    if (!webview) throw new Error("Missing webview");
    Object.assign(webview, { getWebContentsId: guestId, executeJavaScript: read });
    return waitForGuestViewport(browserId, { width: 1024, height: 768 });
  }

  function startResize(read: () => Promise<boolean>, guestId = () => 42) {
    const results: boolean[] = [];
    void resize(read, guestId).then((value) => results.push(value));
    return results;
  }

  async function expectTimeout(results: boolean[]) {
    await vi.advanceTimersByTimeAsync(4999);
    expect(results).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(results).toEqual([false]);
  }

  it("times out at five seconds when the first read stalls", async () => {
    const stalled = new Promise<boolean>(() => {});
    await expectTimeout(startResize(() => stalled));
  });

  it("times out at five seconds when dimensions stay wrong", async () => {
    await expectTimeout(startResize(async () => false));
  });

  it("propagates unexpected guest lookup errors", async () => {
    const failure = new Error("Guest destroyed");
    const result = resize(
      async () => true,
      () => {
        throw failure;
      },
    );
    const check = expect(result).rejects.toBe(failure);
    await vi.advanceTimersByTimeAsync(5000);
    await check;
  });

  it("waits for attachment before reading the viewport", async () => {
    let id = 0;
    const reads: number[] = [];
    const results = startResize(
      async () => {
        reads.push(id);
        return true;
      },
      () => id,
    );
    await vi.advanceTimersByTimeAsync(50);
    expect(reads).toEqual([]);
    expect(results).toEqual([]);
    id = 42;
    await vi.advanceTimersByTimeAsync(4949);
    expect(results).toEqual([true]);
  });

  it("ignores a matching read from a guest replaced during evaluation", async () => {
    let id = 42;
    const results = startResize(
      async () => {
        const original = id === 42;
        await Promise.resolve();
        id = 43;
        return original;
      },
      () => id,
    );
    await expectTimeout(results);
  });
});

// PERF-01 harness math only. Browser-mode Chromium is NOT the Electron
// surface; fixture values below are arithmetic inputs, not measurements.
describe("surface bench harness math (not Electron measurements)", () => {
  it("summarizes fixed fixture samples with median and nearest-rank p95", () => {
    const timeToPaintMs = [40, 12, 24, 18, 30, 22, 26, 16, 34, 20];
    const longFrames = [0, 1, 2, 0, 1, 0, 2, 1, 0, 2];
    const summary = summarizeSurfaceSwitchSamples(
      timeToPaintMs.map((value, index) => ({
        switchIndex: index + 1,
        timeToPaintMs: value,
        longFrames: longFrames[index] as number,
        framesObserved: 600,
      })),
    );

    expect(summary).toEqual({
      sampleCount: 10,
      medianTimeToPaintMs: 23,
      p95TimeToPaintMs: 40,
      totalLongFrames: 9,
      totalFramesObserved: 6000,
      longFrameRate: 9 / 6000,
    });
  });

  it("returns null instead of inventing a summary for zero samples", () => {
    expect(summarizeSurfaceSwitchSamples([])).toBeNull();
  });

  it("rejects negative fixture values instead of summarizing them", () => {
    expect(() =>
      summarizeSurfaceSwitchSamples([
        { switchIndex: 1, timeToPaintMs: -1, longFrames: 0, framesObserved: 60 },
      ]),
    ).toThrow(RangeError);
  });

  it("counts long frames from a deterministic fake rAF cadence", () => {
    let pending: ((timeMs: number) => void) | null = null;
    const probe = startSurfaceFrameProbe({
      requestAnimationFrame: (callback) => {
        pending = callback;
      },
      now: () => 0,
    });
    const tick = (timeMs: number) => {
      const callback = pending;
      pending = null;
      if (!callback) {
        throw new Error("Expected a scheduled frame callback");
      }
      callback(timeMs);
    };

    tick(16);
    tick(32);
    tick(120);
    tick(136);

    expect(probe.stop()).toEqual({
      framesObserved: 4,
      longFrames: 1,
      frameDeltasMs: [16, 16, 88, 16],
    });
  });
});
