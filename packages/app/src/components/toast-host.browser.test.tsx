import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TOAST_FADE_MS,
  ToastViewport,
  useToastHost,
  type ToastApi,
  type ToastState,
} from "@/components/toast-host";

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

  it("keeps the sidebar container height and toast position intact during fade, blocks pointer events immediately, and unmounts after the fade", async () => {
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

    const beforeAlertRect = alertBefore.getBoundingClientRect();
    const beforeStackHeight = stackBefore.getBoundingClientRect().height;
    expect(beforeStackHeight).toBeGreaterThan(0);

    act(() => dismiss());

    // The toast stays mounted in its real stack container at the exact same coordinates while
    // fading so bottom-anchored native containers never collapse beneath it.
    const alertDuring = sidebar.querySelector<HTMLElement>(
      '[data-testid="workspace-archived-toast"]',
    );
    if (!alertDuring) throw new Error("Toast unmounted before its fade finished");
    const duringAlertRect = alertDuring.getBoundingClientRect();
    expect(duringAlertRect.top).toBeCloseTo(beforeAlertRect.top, 0);
    expect(duringAlertRect.bottom).toBeCloseTo(beforeAlertRect.bottom, 0);
    expect(stackBefore.getBoundingClientRect().height).toBeCloseTo(beforeStackHeight, 0);

    // A fading toast stops taking input and leaves the accessibility tree immediately.
    const slotDuring = alertDuring.parentElement;
    expect(slotDuring).not.toBeNull();
    expect(getComputedStyle(slotDuring!).pointerEvents).toBe("none");
    expect(slotDuring!.getAttribute("aria-hidden")).toBe("true");

    await expect
      .poll(() => sidebar.querySelector('[data-testid="workspace-archived-toast"]'), {
        timeout: TOAST_FADE_MS + 1000,
      })
      .toBeNull();
  });

  it("keeps a fading transient toast strictly above a persistent toast without collapsing the stack", async () => {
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
    const stack = transientBefore?.parentElement?.parentElement;
    if (!transientBefore || !persistentBefore || !stack) {
      throw new Error("Stacked toast tree is not mounted");
    }

    const transientRectBefore = transientBefore.getBoundingClientRect();
    const persistentRectBefore = persistentBefore.getBoundingClientRect();
    const stackHeightBefore = stack.getBoundingClientRect().height;
    expect(transientRectBefore.bottom).toBeLessThan(persistentRectBefore.top);

    act(() => dismiss());

    const transientDuring = sidebar.querySelector<HTMLElement>(
      '[data-testid="workspace-archived-toast"]',
    );
    const persistentDuring = sidebar.querySelector<HTMLElement>(
      '[data-testid="workspace-selection-toast"]',
    );
    if (!transientDuring || !persistentDuring) {
      throw new Error("Stacked toasts missing during fade");
    }

    const transientRectDuring = transientDuring.getBoundingClientRect();
    const persistentRectDuring = persistentDuring.getBoundingClientRect();
    expect(transientRectDuring.top).toBeCloseTo(transientRectBefore.top, 0);
    expect(transientRectDuring.bottom).toBeLessThan(persistentRectDuring.top);
    expect(persistentRectDuring.top).toBeCloseTo(persistentRectBefore.top, 0);
    expect(stack.getBoundingClientRect().height).toBeCloseTo(stackHeightBefore, 0);

    await expect
      .poll(() => sidebar.querySelector('[data-testid="workspace-archived-toast"]'), {
        timeout: TOAST_FADE_MS + 1000,
      })
      .toBeNull();
    // Persistent bar stays anchored at the exact same position after the transient toast clears.
    expect(persistentDuring.getBoundingClientRect().top).toBeCloseTo(persistentRectBefore.top, 0);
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
    act(() => dismissFirst());

    // A second toast arrives while the first is still fading out.
    act(() => {
      toast.show("Second archive", { durationMs: null });
    });

    expect(sidebar.querySelectorAll('[role="alert"]').length).toBe(1);
    expect(shownMessage()).toBe("Second archive");
    const slot = sidebar.querySelector<HTMLElement>('[role="alert"]')?.parentElement;
    expect(slot?.getAttribute("aria-hidden")).not.toBe("true");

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
    if (!alertBefore) throw new Error("App-shell toast is not mounted");
    const rectBefore = alertBefore.getBoundingClientRect();

    act(() => dismiss());

    const alertDuring = document.querySelector<HTMLElement>('[data-testid="app-shell-toast"]');
    if (!alertDuring) throw new Error("App-shell toast unmounted before its fade finished");
    expect(alertDuring.getBoundingClientRect().top).toBeCloseTo(rectBefore.top, 0);
    // Walk up to the fading Animated.View slot wrapping the widthBoundary.
    const fadingSlot = alertDuring.parentElement?.parentElement;
    expect(fadingSlot).not.toBeNull();
    expect(getComputedStyle(fadingSlot!).pointerEvents).toBe("none");
    expect(fadingSlot!.getAttribute("aria-hidden")).toBe("true");

    await expect
      .poll(() => document.querySelector('[data-testid="app-shell-toast"]'), {
        timeout: TOAST_FADE_MS + 1000,
      })
      .toBeNull();
  });
});

function gapAboveSidebarEdge(sidebar: HTMLElement): number {
  const toast = sidebar.querySelector('[role="alert"]');
  if (!toast) throw new Error("The toast is missing");
  return sidebar.getBoundingClientRect().bottom - toast.getBoundingClientRect().bottom;
}
