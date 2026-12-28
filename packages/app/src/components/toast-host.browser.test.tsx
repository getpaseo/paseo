import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AppShellTopSlot,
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

  it("blocks pointer events immediately and unmounts after the fade in sidebar placement", async () => {
    const { api: toast } = mountToastHost();
    const sidebar = container!;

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
    if (!alertBefore || !slotBefore) throw new Error("Toast tree is not mounted");

    await waitForFullOpacity(slotBefore);

    act(() => dismiss());

    // A fading toast stops taking input and leaves the accessibility tree immediately.
    expect(getComputedStyle(slotBefore).pointerEvents).toBe("none");
    expect(slotBefore.getAttribute("aria-hidden")).toBe("true");

    await waitForToastRemoval(sidebar, "workspace-archived-toast");
  });

  it("unmounts a dismissed transient toast while keeping a persistent toast mounted", async () => {
    const { api: toast, setPersistentToast } = mountToastHost();
    const sidebar = container!;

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
    if (!transientBefore || !persistentBefore || !transientSlot) {
      throw new Error("Stacked toast tree is not mounted");
    }

    await waitForFullOpacity(transientSlot);

    act(() => dismiss());

    await waitForToastRemoval(sidebar, "workspace-archived-toast");
    expect(sidebar.querySelector('[data-testid="workspace-selection-toast"]')).toBe(
      persistentBefore,
    );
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

    act(() => dismiss());

    expect(getComputedStyle(fadingSlot).pointerEvents).toBe("none");
    expect(fadingSlot.getAttribute("aria-hidden")).toBe("true");

    await waitForToastRemoval(document, "app-shell-toast");
  });

  it("clears desktop workspace chrome top/left/right insets when registered and resets on unmount", async () => {
    let api: ToastApi | null = null;
    let setChromeActive: ((active: boolean) => void) | null = null;
    const chromeTopExtra = 38;
    const chromeLeft = 260;
    function ChromeHost() {
      const host = useToastHost();
      const [active, setActive] = useState(false);
      api = host.api;
      setChromeActive = setActive;
      useRegisterAppShellToastChrome(active, {
        topExtra: chromeTopExtra,
        left: chromeLeft,
        right: 0,
      });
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
    if (!alert) throw new Error("Chrome toast is not mounted");
    const defaultRect = alert.getBoundingClientRect();

    act(() => {
      setChromeActive!(true);
    });
    const clearedRect = alert.getBoundingClientRect();
    expect(clearedRect.top - defaultRect.top).toBeGreaterThanOrEqual(chromeTopExtra);
    expect(clearedRect.left).toBeGreaterThanOrEqual(chromeLeft);
    expect(clearedRect.left).toBeGreaterThan(defaultRect.left);

    act(() => {
      setChromeActive!(false);
    });
    const resetRect = alert.getBoundingClientRect();
    expect(resetRect.top).toBe(defaultRect.top);
    expect(resetRect.left).toBe(defaultRect.left);
  });

  it("moves app-shell toasts below the top slot while it is mounted", () => {
    let api: ToastApi | null = null;
    let setSlotShown: ((shown: boolean) => void) | null = null;
    function SlotHost() {
      const host = useToastHost();
      const [isSlotShown, setShown] = useState(false);
      api = host.api;
      setSlotShown = setShown;
      return (
        <>
          {isSlotShown ? (
            <AppShellTopSlot height={44}>
              <div data-testid="slot-content">Recording</div>
            </AppShellTopSlot>
          ) : null}
          <ToastViewport toast={host.toast} onDismiss={host.dismiss} placement="app-shell" />
        </>
      );
    }
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() =>
      root?.render(
        <SafeAreaProvider>
          <SlotHost />
        </SafeAreaProvider>,
      ),
    );
    act(() => {
      api!.show("Agent archived", { durationMs: null, testID: "slot-toast" });
    });
    const alert = document.querySelector<HTMLElement>('[data-testid="slot-toast"]')!;
    const topWithoutSlot = alert.getBoundingClientRect().top;

    act(() => setSlotShown!(true));
    const slot = document.querySelector<HTMLElement>('[data-testid="slot-content"]')!;
    expect(alert.getBoundingClientRect().top).toBeGreaterThan(slot.getBoundingClientRect().bottom);

    act(() => setSlotShown!(false));
    expect(alert.getBoundingClientRect().top).toBe(topWithoutSlot);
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

async function waitForToastRemoval(rootNode: ParentNode, testID: string): Promise<void> {
  await vi.waitFor(
    () => {
      expect(rootNode.querySelector(`[data-testid="${testID}"]`)).toBeNull();
    },
    { timeout: TOAST_FADE_MS + 1500 },
  );
}
