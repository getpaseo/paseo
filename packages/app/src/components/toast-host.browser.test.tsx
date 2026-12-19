import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TOAST_FADE_MS,
  ToastViewport,
  useRegisterAppShellToastChrome,
  useToastHost,
  type ToastApi,
  type ToastState,
} from "@/components/toast-host";
import { SidebarToastRegion, SidebarToastStage } from "@/components/sidebar/sidebar-toast-region";
import { ToastProvider, useToast } from "@/contexts/toast-context";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.useRealTimers();
});

function mountToastHost(): {
  api: ToastApi;
  setPersistentToast: (toast: ToastState | null) => void;
} {
  let api: ToastApi | null = null;
  let setPersistentToast: ((toast: ToastState | null) => void) | null = null;
  function Host() {
    const host = useToastHost();
    const [persistentToast, setPersistent] = useState<ToastState | null>(null);
    api = host.api;
    setPersistentToast = setPersistent;
    return (
      <ToastViewport
        toast={host.toast}
        persistentToast={persistentToast}
        onDismiss={host.dismiss}
        placement="sidebar"
      />
    );
  }
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root?.render(
      <SafeAreaProvider>
        <Host />
      </SafeAreaProvider>,
    ),
  );
  if (!api || !setPersistentToast) throw new Error("The toast host did not render");
  return { api, setPersistentToast };
}

function shownMessage(): string | null {
  return document.querySelector('[data-testid="app-toast-message"]')?.textContent ?? null;
}

function makePersistentToast(content: string): ToastState {
  return {
    id: -1,
    content,
    nativeMessage: content,
    variant: "default",
    layout: "action",
    durationMs: null,
    testID: "workspace-selection-toast",
  };
}

describe("ToastViewport", () => {
  it("keeps a new toast when the toast it replaced times out before the next render", () => {
    vi.useFakeTimers();
    const { api: toast } = mountToastHost();
    act(() => {
      toast.show("Installed review");
    });
    act(() => {
      vi.advanceTimersByTime(2199);
    });

    // The new toast is in state, but React has not rendered it, so the old toast's timer is
    // still scheduled when it expires.
    act(() => {
      toast.show("Reloaded review");
      vi.advanceTimersByTime(1);
    });

    expect(shownMessage()).toBe("Reloaded review");
    act(() => {
      vi.advanceTimersByTime(2199);
    });
    expect(shownMessage()).toBe("Reloaded review");
  });

  it("fades the sidebar toast from its current anchor after the sidebar shrinks", () => {
    const { api: toast } = mountToastHost();
    const sidebar = container!;
    sidebar.style.position = "relative";
    sidebar.style.height = "160px";

    let dismiss = () => {};
    act(() => {
      dismiss = toast.show("Workspace archived", { durationMs: null });
    });
    const initialGap = gapAboveSidebarEdge(sidebar);

    // Parent layout can move the toast without a React update to the toast itself.
    sidebar.style.height = "120px";
    expect(gapAboveSidebarEdge(sidebar)).toBeCloseTo(initialGap, 0);

    act(() => dismiss());
    expect(gapAboveSidebarEdge(sidebar)).toBeCloseTo(initialGap, 0);
  });

  it("keeps the sidebar container height and toast position intact across every fade frame, blocks pointer events immediately, and unmounts after the fade", async () => {
    const { api: toast } = mountToastHost();
    const sidebar = container!;
    sidebar.style.position = "relative";
    sidebar.style.width = "320px";
    sidebar.style.height = "240px";

    let dismiss = () => {};
    act(() => {
      dismiss = toast.show("Workspace archived", {
        durationMs: null,
        testID: "workspace-archived-toast",
      });
    });

    const alertBefore = sidebar.querySelector<HTMLElement>(
      '[data-testid="workspace-archived-toast"]',
    );
    const slotBefore = alertBefore?.parentElement;
    const stackBefore = slotBefore?.parentElement;
    if (!alertBefore || !slotBefore || !stackBefore) throw new Error("Toast tree is not mounted");

    await waitForFullOpacity(slotBefore);

    const beforeAlertRect = alertBefore.getBoundingClientRect();
    const beforeStackHeight = stackBefore.getBoundingClientRect().height;
    expect(beforeStackHeight).toBeGreaterThan(0);

    act(() => dismiss());

    // A fading toast stops taking input and leaves the accessibility tree immediately.
    expect(getComputedStyle(slotBefore).pointerEvents).toBe("none");
    expect(slotBefore.getAttribute("aria-hidden")).toBe("true");

    const frames = await sampleWhileMounted(
      () => sidebar.querySelector<HTMLElement>('[data-testid="workspace-archived-toast"]'),
      (alert) => ({
        top: alert.getBoundingClientRect().top,
        bottom: alert.getBoundingClientRect().bottom,
        stackHeight: stackBefore.getBoundingClientRect().height,
        opacity: readOpacity(alert.parentElement!),
      }),
    );

    expect(frames.length).toBeGreaterThan(0);
    // At least one frame shows an intermediate fade state (not an instant unmount or jump).
    expect(frames.some((frame) => frame.opacity > 0 && frame.opacity < 1)).toBe(true);
    for (const frame of frames) {
      expect(frame.top).toBeCloseTo(beforeAlertRect.top, 0);
      expect(frame.bottom).toBeCloseTo(beforeAlertRect.bottom, 0);
      expect(frame.stackHeight).toBeCloseTo(beforeStackHeight, 0);
    }
    expect(sidebar.querySelector('[data-testid="workspace-archived-toast"]')).toBeNull();
  });

  it("keeps a fading transient toast strictly above a persistent toast across every fade frame without collapsing the stack", async () => {
    const { api: toast, setPersistentToast } = mountToastHost();
    const sidebar = container!;
    sidebar.style.position = "relative";
    sidebar.style.width = "320px";
    sidebar.style.height = "320px";

    let dismiss = () => {};
    act(() => {
      setPersistentToast(makePersistentToast("1 selected"));
      dismiss = toast.show("Workspace archived", {
        durationMs: null,
        testID: "workspace-archived-toast",
      });
    });

    const transientBefore = sidebar.querySelector<HTMLElement>(
      '[data-testid="workspace-archived-toast"]',
    );
    const persistentBefore = sidebar.querySelector<HTMLElement>(
      '[data-testid="workspace-selection-toast"]',
    );
    const transientSlot = transientBefore?.parentElement;
    const stack = transientSlot?.parentElement;
    if (!transientBefore || !persistentBefore || !transientSlot || !stack) {
      throw new Error("Stacked toast tree is not mounted");
    }

    await waitForFullOpacity(transientSlot);

    const transientRectBefore = transientBefore.getBoundingClientRect();
    const persistentRectBefore = persistentBefore.getBoundingClientRect();
    const stackHeightBefore = stack.getBoundingClientRect().height;
    expect(transientRectBefore.bottom).toBeLessThan(persistentRectBefore.top);

    act(() => dismiss());

    const frames = await sampleWhileMounted(
      () => sidebar.querySelector<HTMLElement>('[data-testid="workspace-archived-toast"]'),
      (transient) => {
        const transientRect = transient.getBoundingClientRect();
        const persistentRect = persistentBefore.getBoundingClientRect();
        return {
          transientTop: transientRect.top,
          transientBottom: transientRect.bottom,
          persistentTop: persistentRect.top,
          stackHeight: stack.getBoundingClientRect().height,
          opacity: readOpacity(transient.parentElement!),
        };
      },
    );

    expect(frames.length).toBeGreaterThan(0);
    expect(frames.some((frame) => frame.opacity > 0 && frame.opacity < 1)).toBe(true);
    for (const frame of frames) {
      expect(frame.transientTop).toBeCloseTo(transientRectBefore.top, 0);
      expect(frame.transientBottom).toBeLessThan(frame.persistentTop);
      expect(frame.persistentTop).toBeCloseTo(persistentRectBefore.top, 0);
      expect(frame.stackHeight).toBeCloseTo(stackHeightBefore, 0);
    }
    expect(sidebar.querySelector('[data-testid="workspace-archived-toast"]')).toBeNull();
    // Persistent bar stays anchored at the exact same position after the transient toast clears.
    expect(persistentBefore.getBoundingClientRect().top).toBeCloseTo(persistentRectBefore.top, 0);
  });

  it("replaces a mid-fade toast in place without duplicating alerts or letting the cancelled fade clear it", async () => {
    const { api: toast } = mountToastHost();
    const sidebar = container!;
    sidebar.style.position = "relative";
    sidebar.style.width = "320px";
    sidebar.style.height = "240px";

    let dismissFirst = () => {};
    act(() => {
      dismissFirst = toast.show("First archive", { durationMs: null });
    });

    const firstSlot = sidebar.querySelector<HTMLElement>('[role="alert"]')?.parentElement;
    if (!firstSlot) throw new Error("First toast slot is not mounted");
    await waitForFullOpacity(firstSlot);

    act(() => dismissFirst());

    // Wait until the fade-out has visibly started before replacing it.
    await expect
      .poll(
        () => {
          const slot = sidebar.querySelector<HTMLElement>('[role="alert"]')?.parentElement;
          return slot ? readOpacity(slot) : -1;
        },
        { timeout: TOAST_FADE_MS + 500, interval: 8 },
      )
      .toBeLessThan(0.95);
    expect(sidebar.querySelectorAll('[role="alert"]').length).toBe(1);

    // A second toast arrives while the first is visibly fading out.
    act(() => {
      toast.show("Second archive", { durationMs: null });
    });

    expect(sidebar.querySelectorAll('[role="alert"]').length).toBe(1);
    expect(shownMessage()).toBe("Second archive");
    const slot = sidebar.querySelector<HTMLElement>('[role="alert"]')?.parentElement;
    if (!slot) throw new Error("Replaced toast slot is not mounted");
    expect(slot.getAttribute("aria-hidden")).not.toBe("true");
    await waitForFullOpacity(slot);

    // Wait past the first toast's fade duration: the cancelled fade must never clear the new toast.
    await new Promise((resolve) => setTimeout(resolve, TOAST_FADE_MS + 120));
    expect(sidebar.querySelectorAll('[role="alert"]').length).toBe(1);
    expect(shownMessage()).toBe("Second archive");
  });

  it("blocks pointer events while fading and unmounts after the fade in app-shell placement", async () => {
    let api: ToastApi | null = null;
    function AppShellHost() {
      const host = useToastHost();
      api = host.api;
      return <ToastViewport toast={host.toast} onDismiss={host.dismiss} placement="app-shell" />;
    }
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root?.render(
        <SafeAreaProvider>
          <AppShellHost />
        </SafeAreaProvider>,
      ),
    );
    if (!api) throw new Error("The app-shell toast host did not render");

    let dismiss = () => {};
    act(() => {
      dismiss = api!.show("Copied", { durationMs: null, testID: "app-shell-toast" });
    });

    const alertBefore = document.querySelector<HTMLElement>('[data-testid="app-shell-toast"]');
    // Walk up to the fading Animated.View slot wrapping the widthBoundary.
    const fadingSlot = alertBefore?.parentElement?.parentElement;
    if (!alertBefore || !fadingSlot) throw new Error("App-shell toast is not mounted");
    await waitForFullOpacity(fadingSlot);
    const rectBefore = alertBefore.getBoundingClientRect();

    act(() => dismiss());

    expect(getComputedStyle(fadingSlot).pointerEvents).toBe("none");
    expect(fadingSlot.getAttribute("aria-hidden")).toBe("true");

    const frames = await sampleWhileMounted(
      () => document.querySelector<HTMLElement>('[data-testid="app-shell-toast"]'),
      (alert) => ({
        top: alert.getBoundingClientRect().top,
        opacity: readOpacity(alert.parentElement!.parentElement!),
      }),
    );

    expect(frames.length).toBeGreaterThan(0);
    expect(frames.some((frame) => frame.opacity > 0 && frame.opacity < 1)).toBe(true);
    for (const frame of frames) {
      expect(frame.top).toBeCloseTo(rectBefore.top, 0);
    }
    expect(document.querySelector('[data-testid="app-shell-toast"]')).toBeNull();
  });

  it("clears desktop workspace chrome top/left/right insets when registered and resets on unmount", async () => {
    let api: ToastApi | null = null;
    let setChromeActive: ((active: boolean) => void) | null = null;
    function ChromeHost() {
      const host = useToastHost();
      const [active, setActive] = useState(false);
      api = host.api;
      setChromeActive = setActive;
      useRegisterAppShellToastChrome(active, { topExtra: 38, left: 260, right: 0 });
      return <ToastViewport toast={host.toast} onDismiss={host.dismiss} placement="app-shell" />;
    }
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root?.render(
        <SafeAreaProvider>
          <ChromeHost />
        </SafeAreaProvider>,
      ),
    );
    if (!api || !setChromeActive) throw new Error("Chrome host did not render");

    act(() => {
      api!.show("Agent archived", { durationMs: null, testID: "chrome-toast" });
    });
    const alert = document.querySelector<HTMLElement>('[data-testid="chrome-toast"]');
    const slot = alert?.parentElement?.parentElement as HTMLElement | null;
    if (!alert || !slot) throw new Error("Chrome toast is not mounted");
    const defaultTop = alert.getBoundingClientRect().top;
    const defaultLeft = Number.parseFloat(getComputedStyle(slot).left);

    act(() => {
      setChromeActive!(true);
    });
    const clearedRect = alert.getBoundingClientRect();
    expect(clearedRect.top - defaultTop).toBe(42);
    expect(Number.parseFloat(getComputedStyle(slot).left) - defaultLeft).toBe(260);

    act(() => {
      setChromeActive!(false);
    });
    expect(alert.getBoundingClientRect().top).toBe(defaultTop);
    expect(Number.parseFloat(getComputedStyle(slot).left)).toBe(defaultLeft);
  });

  it("updates a toast in place with the same updateKey without resetting its dismiss timer", () => {
    vi.useFakeTimers();
    const { api: toast } = mountToastHost();
    const updateKey = {};
    let dismissCount = 0;

    act(() => {
      toast.show("Workspace archived", {
        durationMs: 6000,
        updateKey,
        onDismiss: () => {
          dismissCount += 1;
        },
      });
    });
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(shownMessage()).toBe("Workspace archived");
    expect(dismissCount).toBe(0);

    // Updating in place with the same updateKey updates copy without resetting the 6s timer.
    act(() => {
      toast.show("Workspace archived. Folder left behind", {
        variant: "warning",
        durationMs: 6000,
        updateKey,
        onDismiss: () => {
          dismissCount += 1;
        },
      });
    });
    expect(shownMessage()).toBe("Workspace archived. Folder left behind");
    expect(dismissCount).toBe(0);

    // Only the remaining 2000ms elapses before the toast dismisses.
    act(() => {
      vi.advanceTimersByTime(1999);
    });
    expect(dismissCount).toBe(0);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(dismissCount).toBe(1);
  });

  it("reports replaced vs dismissed onDismiss reasons and fires whenIdle once the host clears", () => {
    vi.useFakeTimers();
    const { api: toast } = mountToastHost();
    const reasons: Array<string | undefined> = [];
    let idleRan = false;
    const showQueuedWarning = () => {
      idleRan = true;
      toast.show("Queued folder warning", { variant: "warning", durationMs: 5000 });
    };
    const handleUndoDismiss = (reason?: string) => {
      reasons.push(reason);
      if (reason === "replaced") {
        toast.whenIdle?.(showQueuedWarning);
      }
    };

    act(() => {
      toast.show("Undo toast", {
        durationMs: 6000,
        onDismiss: handleUndoDismiss,
      });
    });

    // Replacing with an error toast must NOT run whenIdle immediately or hide the error.
    act(() => {
      toast.error("Host disconnected");
    });
    expect(reasons).toEqual(["replaced"]);
    expect(idleRan).toBe(false);
    expect(shownMessage()).toBe("Host disconnected");

    // Once the 3200ms error toast times out, whenIdle runs and shows the queued warning.
    act(() => {
      vi.advanceTimersByTime(3200);
    });
    expect(idleRan).toBe(true);
    expect(shownMessage()).toBe("Queued folder warning");
  });

  it("forwards whenIdle through SidebarToastRegion so queued warnings appear after a replacing error clears", () => {
    vi.useFakeTimers();
    let sidebarApi: ToastApi | null = null;
    function CaptureSidebarToast() {
      sidebarApi = useToast();
      return null;
    }
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <SafeAreaProvider>
          <ToastProvider>
            <SidebarToastRegion active>
              <SidebarToastStage>
                <CaptureSidebarToast />
              </SidebarToastStage>
            </SidebarToastRegion>
          </ToastProvider>
        </SafeAreaProvider>,
      );
    });
    const toast = sidebarApi!;
    const showWarning = () => {
      toast.show("Sidebar folder warning", { variant: "warning", durationMs: 5000 });
    };
    const handleUndoDismiss = (reason?: string) => {
      if (reason === "replaced") {
        toast.whenIdle?.(showWarning);
      }
    };

    act(() => {
      toast.show("Sidebar undo", { durationMs: 6000, onDismiss: handleUndoDismiss });
    });
    act(() => {
      toast.error("Sidebar failure");
    });
    expect(shownMessage()).toBe("Sidebar failure");

    act(() => {
      vi.advanceTimersByTime(3200);
    });
    expect(shownMessage()).toBe("Sidebar folder warning");
  });
});

function readOpacity(element: HTMLElement): number {
  return Number.parseFloat(getComputedStyle(element).opacity);
}

async function waitForFullOpacity(element: HTMLElement): Promise<void> {
  await expect
    .poll(() => readOpacity(element), { timeout: TOAST_FADE_MS + 1000, interval: 10 })
    .toBeGreaterThanOrEqual(0.99);
}

function sampleWhileMounted<T>(
  query: () => HTMLElement | null,
  read: (element: HTMLElement) => T,
): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const samples: T[] = [];
    const deadline = performance.now() + TOAST_FADE_MS + 1500;
    const step = () => {
      const element = query();
      if (!element) {
        resolve(samples);
        return;
      }
      samples.push(read(element));
      if (performance.now() > deadline) {
        reject(new Error("Toast stayed mounted past its fade deadline"));
        return;
      }
      requestAnimationFrame(step);
    };
    step();
  });
}

function gapAboveSidebarEdge(sidebar: HTMLElement): number {
  const toast = sidebar.querySelector('[role="alert"]');
  if (!toast) throw new Error("The toast is missing");
  return sidebar.getBoundingClientRect().bottom - toast.getBoundingClientRect().bottom;
}
