import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { NavigationContext } from "expo-router/react-navigation";
import { afterEach, describe, expect, it } from "vitest";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { usePanelStore } from "@/stores/panel-store";
import { useSettingsContentPresented, type SettingsContentPresentationDeps } from "./index";
import { settingsPresentation } from "./session";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function createTestNavigation() {
  let focused = true;
  let options: Record<string, unknown> = {};
  const listeners = new Map<string, Set<(event: unknown) => void>>();

  const navigation = {
    isFocused: () => focused,
    setOptions: (next: Record<string, unknown>) => {
      options = { ...options, ...next };
    },
    addListener: (event: string, listener: (event: unknown) => void) => {
      let bucket = listeners.get(event);
      if (!bucket) {
        bucket = new Set();
        listeners.set(event, bucket);
      }
      bucket.add(listener);
      return () => {
        bucket?.delete(listener);
      };
    },
  };

  return {
    navigation: navigation as never,
    getOptions() {
      return options;
    },
    listenerCount(event: string) {
      return listeners.get(event)?.size ?? 0;
    },
    blur() {
      focused = false;
      for (const listener of listeners.get("blur") ?? []) listener(undefined);
    },
    focus() {
      focused = true;
      for (const listener of listeners.get("focus") ?? []) listener(undefined);
    },
    emitTransition(event: "transitionStart" | "transitionEnd", closing: boolean) {
      for (const listener of listeners.get(event) ?? []) listener({ data: { closing } });
    },
    emitBeforeRemove(type: string) {
      let prevented = false;
      for (const listener of listeners.get("beforeRemove") ?? []) {
        listener({
          data: { action: { type } },
          preventDefault: () => {
            prevented = true;
          },
        });
      }
      return prevented;
    },
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;
const initialPanelState = usePanelStore.getState();

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  usePanelStore.setState(initialPanelState, true);
  settingsPresentation.enterRoute({ key: "reset", pathname: "/open-project" }, null);
  settingsPresentation.clearSidebarReturn();
});

function mountHook(
  navigation: ReturnType<typeof createTestNavigation>["navigation"],
  options: { isRoot?: boolean; deps?: SettingsContentPresentationDeps } = {},
) {
  let onContentLayout = () => {};
  function Harness({ isRoot, deps }: { isRoot?: boolean; deps?: SettingsContentPresentationDeps }) {
    onContentLayout = useSettingsContentPresented(isRoot, deps);
    return null;
  }

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);

  const renderHarness = (
    next: { isRoot?: boolean; deps?: SettingsContentPresentationDeps } = options,
  ) => {
    act(() => {
      root?.render(
        <NavigationContext.Provider value={navigation}>
          <Harness isRoot={next.isRoot} deps={next.deps} />
        </NavigationContext.Provider>,
      );
    });
  };

  renderHarness(options);

  return {
    rerender: renderHarness,
    triggerLayout: () => {
      act(() => {
        onContentLayout();
      });
    },
  };
}

describe("useSettingsContentPresented", () => {
  const origin: ActiveWorkspaceSelection = { serverId: "host-a", workspaceId: "ws-origin" };

  it("slides the sidebar away on focused web layout and ignores unfocused layouts", () => {
    const panels = usePanelStore.getState();
    panels.applyPanelLayout({ isCompact: true, leftSidebar: "suspended" });
    panels.showMobileAgentList();
    settingsPresentation.beginSidebarVisit(origin);

    const nav = createTestNavigation();
    const { triggerLayout } = mountHook(nav.navigation, {
      isRoot: true,
      deps: { platform: "web", isCompact: true },
    });

    expect(nav.listenerCount("transitionStart")).toBe(0);
    expect(nav.listenerCount("transitionEnd")).toBe(0);
    expect(nav.listenerCount("beforeRemove")).toBe(0);

    act(() => {
      nav.blur();
    });
    triggerLayout();
    expect(settingsPresentation.store.getState().sidebarReturn?.phase).toBe("opening");
    expect(usePanelStore.getState().mobilePanel.target).toBe("agent-list");

    act(() => {
      nav.focus();
    });
    triggerLayout();
    expect(settingsPresentation.store.getState().sidebarReturn?.phase).toBe("open");
    expect(usePanelStore.getState().mobilePanel.target).toBe("agent");

    const settledRevision = usePanelStore.getState().mobilePanel.revision;
    triggerLayout();
    expect(usePanelStore.getState().mobilePanel.revision).toBe(settledRevision);
  });

  it("presents on native non-closing transitions and intercepts root Back for the sidebar slide", () => {
    const panels = usePanelStore.getState();
    panels.applyPanelLayout({ isCompact: true, leftSidebar: "suspended" });
    panels.showMobileAgentList();
    const openRev = usePanelStore.getState().mobilePanel.revision;
    settingsPresentation.syncSettledPanel({ target: "agent-list", revision: openRev });
    settingsPresentation.beginSidebarVisit(origin);

    const navigated: ActiveWorkspaceSelection[] = [];
    const nav = createTestNavigation();
    const { triggerLayout } = mountHook(nav.navigation, {
      isRoot: true,
      deps: {
        platform: "native",
        isCompact: true,
        onNavigateToWorkspace: (destination) => navigated.push(destination),
      },
    });

    // Layout on native precedes transition appearance and must not slide the sidebar yet.
    expect(nav.getOptions().gestureEnabled).toBe(false);
    triggerLayout();
    expect(settingsPresentation.store.getState().sidebarReturn?.phase).toBe("opening");
    expect(usePanelStore.getState().mobilePanel.target).toBe("agent-list");

    // Closing transitions from another screen do not mark Settings as presented.
    act(() => {
      nav.emitTransition("transitionStart", true);
      nav.emitTransition("transitionEnd", true);
    });
    expect(settingsPresentation.store.getState().sidebarReturn?.phase).toBe("opening");

    act(() => {
      nav.emitTransition("transitionStart", false);
    });
    expect(settingsPresentation.store.getState().sidebarReturn?.phase).toBe("open");
    expect(usePanelStore.getState().mobilePanel.target).toBe("agent");

    // Non-back navigation actions are left untouched.
    expect(nav.emitBeforeRemove("NAVIGATE")).toBe(false);

    // Back intercepts removal, slides the sidebar in, and waits for settlement before navigating.
    expect(nav.emitBeforeRemove("GO_BACK")).toBe(true);
    expect(usePanelStore.getState().mobilePanel.target).toBe("agent-list");
    expect(settingsPresentation.store.getState().sidebarReturn?.phase).toBe("closing");
    expect(navigated).toEqual([]);

    // POP behaves identically and deduplicates while already closing.
    expect(nav.emitBeforeRemove("POP")).toBe(true);
    expect(navigated).toEqual([]);
  });

  it("completes immediately on native Back if closed before the open slide starts", () => {
    const panels = usePanelStore.getState();
    panels.applyPanelLayout({ isCompact: true, leftSidebar: "suspended" });
    panels.showMobileAgentList();
    const openRev = usePanelStore.getState().mobilePanel.revision;
    settingsPresentation.syncSettledPanel({ target: "agent-list", revision: openRev });
    settingsPresentation.beginSidebarVisit(origin);

    const navigated: ActiveWorkspaceSelection[] = [];
    const nav = createTestNavigation();
    mountHook(nav.navigation, {
      isRoot: true,
      deps: {
        platform: "native",
        isCompact: true,
        onNavigateToWorkspace: (destination) => navigated.push(destination),
      },
    });

    let prevented = false;
    act(() => {
      prevented = nav.emitBeforeRemove("GO_BACK");
    });
    expect(prevented).toBe(true);
    expect(settingsPresentation.store.getState().sidebarReturn?.phase).toBe("completing");
    expect(nav.getOptions().gestureEnabled).toBeUndefined();
    expect(navigated).toEqual([origin]);

    // Once completing, removal is no longer intercepted.
    expect(nav.emitBeforeRemove("GO_BACK")).toBe(false);
  });

  it("does not intercept Back on Settings detail screens, wide layouts, or non-sidebar visits", () => {
    const nav = createTestNavigation();
    const { rerender } = mountHook(nav.navigation, {
      isRoot: false,
      deps: { platform: "native", isCompact: true },
    });
    expect(nav.listenerCount("beforeRemove")).toBe(0);

    rerender({ isRoot: true, deps: { platform: "native", isCompact: false } });
    expect(nav.listenerCount("beforeRemove")).toBe(0);

    // On compact root without a sidebar visit, beforeRemove is attached but allows default Back.
    rerender({ isRoot: true, deps: { platform: "native", isCompact: true } });
    expect(nav.listenerCount("beforeRemove")).toBe(1);
    expect(nav.getOptions().gestureEnabled).toBeUndefined();
    expect(nav.emitBeforeRemove("GO_BACK")).toBe(false);
  });
});
