import { describe, expect, it } from "vitest";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { createSettingsPresentation } from "./model";
import {
  attachSettingsNativeTransitions,
  attachSettingsRootBackGuard,
  presentSettingsWebContent,
  shouldDisableSettingsNativeBackSwipe,
  syncSettingsNativeBackSwipeGesture,
  type SettingsBeforeRemoveEvent,
  type SettingsTransitionEvent,
} from "./content-presentation";

function createTestNavigationAdapter() {
  let options: { gestureEnabled?: boolean } = {};
  const transitionListeners = {
    transitionStart: new Set<(event: SettingsTransitionEvent) => void>(),
    transitionEnd: new Set<(event: SettingsTransitionEvent) => void>(),
  };
  const beforeRemoveListeners = new Set<(event: SettingsBeforeRemoveEvent) => void>();

  function addListener(
    event: "transitionStart" | "transitionEnd",
    listener: (event: SettingsTransitionEvent) => void,
  ): () => void;
  function addListener(
    event: "beforeRemove",
    listener: (event: SettingsBeforeRemoveEvent) => void,
  ): () => void;
  function addListener(
    event: "transitionStart" | "transitionEnd" | "beforeRemove",
    listener:
      | ((event: SettingsTransitionEvent) => void)
      | ((event: SettingsBeforeRemoveEvent) => void),
  ): () => void {
    if (event === "beforeRemove") {
      const fn = listener as (event: SettingsBeforeRemoveEvent) => void;
      beforeRemoveListeners.add(fn);
      return () => {
        beforeRemoveListeners.delete(fn);
      };
    }
    const fn = listener as (event: SettingsTransitionEvent) => void;
    transitionListeners[event].add(fn);
    return () => {
      transitionListeners[event].delete(fn);
    };
  }

  return {
    getOptions: () => options,
    transitionListenerCount: (event: "transitionStart" | "transitionEnd") =>
      transitionListeners[event].size,
    beforeRemoveListenerCount: () => beforeRemoveListeners.size,
    navigation: {
      setOptions: (next: { gestureEnabled: boolean | undefined }) => {
        options = { ...options, ...next };
      },
      addListener,
    },
    emitTransition(event: "transitionStart" | "transitionEnd", closing: boolean) {
      for (const listener of transitionListeners[event]) {
        listener({ data: { closing } });
      }
    },
    emitBeforeRemove(type: string) {
      let prevented = false;
      for (const listener of beforeRemoveListeners) {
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

describe("settings content presentation", () => {
  const origin: ActiveWorkspaceSelection = { serverId: "host-a", workspaceId: "ws-origin" };

  it("presents web Settings content only when focused", () => {
    let presentCalls = 0;
    presentSettingsWebContent({
      isWebPlatform: true,
      focused: false,
      onPresent: () => {
        presentCalls += 1;
      },
    });
    expect(presentCalls).toBe(0);

    presentSettingsWebContent({
      isWebPlatform: true,
      focused: true,
      onPresent: () => {
        presentCalls += 1;
      },
    });
    expect(presentCalls).toBe(1);

    presentSettingsWebContent({
      isWebPlatform: false,
      focused: true,
      onPresent: () => {
        presentCalls += 1;
      },
    });
    expect(presentCalls).toBe(1);
  });

  it("presents native Settings on non-closing transitions and attaches listeners only on native", () => {
    const adapter = createTestNavigationAdapter();
    let presentCalls = 0;
    const onPresent = () => {
      presentCalls += 1;
    };

    const detachWeb = attachSettingsNativeTransitions({
      isWebPlatform: true,
      navigation: adapter.navigation,
      onPresent,
    });
    expect(adapter.transitionListenerCount("transitionStart")).toBe(0);
    expect(adapter.transitionListenerCount("transitionEnd")).toBe(0);
    detachWeb();

    const detachNative = attachSettingsNativeTransitions({
      isWebPlatform: false,
      navigation: adapter.navigation,
      onPresent,
    });
    expect(adapter.transitionListenerCount("transitionStart")).toBe(1);
    expect(adapter.transitionListenerCount("transitionEnd")).toBe(1);

    adapter.emitTransition("transitionStart", true);
    adapter.emitTransition("transitionEnd", true);
    expect(presentCalls).toBe(0);

    adapter.emitTransition("transitionStart", false);
    adapter.emitTransition("transitionEnd", false);
    expect(presentCalls).toBe(2);

    detachNative();
    expect(adapter.transitionListenerCount("transitionStart")).toBe(0);
    expect(adapter.transitionListenerCount("transitionEnd")).toBe(0);
  });

  it("intercepts compact native root Back/POP and disables edge-swipe only during an active sidebar visit", () => {
    const settings = createSettingsPresentation();
    const adapter = createTestNavigationAdapter();
    let panel: { target: "agent" | "agent-list"; revision: number } = {
      target: "agent-list",
      revision: 1,
    };
    settings.syncSettledPanel(panel);
    settings.beginSidebarVisit(origin);

    const disableOnRoot = shouldDisableSettingsNativeBackSwipe({
      isWebPlatform: false,
      isRoot: true,
      isCompact: true,
      sidebarReturn: settings.store.getState().sidebarReturn,
    });
    expect(disableOnRoot).toBe(true);
    syncSettingsNativeBackSwipeGesture({
      isWebPlatform: false,
      isRoot: true,
      disableNativeBackSwipe: disableOnRoot,
      navigation: adapter.navigation,
    });
    expect(adapter.getOptions().gestureEnabled).toBe(false);

    settings.presentContent();
    panel = { target: "agent", revision: 2 };
    settings.syncSettledPanel(panel);

    const navigated: ActiveWorkspaceSelection[] = [];
    const detachBack = attachSettingsRootBackGuard({
      isWebPlatform: false,
      isRoot: true,
      isCompact: true,
      navigation: adapter.navigation,
      onRequestClose: () =>
        settings.beginSidebarClose({
          panel,
          openSidebar: () => {
            panel = { target: "agent-list", revision: 3 };
            return 3;
          },
        }),
      onNavigateToWorkspace: (destination) => navigated.push(destination),
    });

    expect(adapter.emitBeforeRemove("NAVIGATE")).toBe(false);
    expect(adapter.emitBeforeRemove("GO_BACK")).toBe(true);
    expect(settings.store.getState().sidebarReturn?.phase).toBe("closing");
    expect(navigated).toEqual([]);

    expect(adapter.emitBeforeRemove("POP")).toBe(true);
    expect(navigated).toEqual([]);

    // Once settled open, completes immediately on Back and restores swipe option.
    const completingSettings = createSettingsPresentation();
    completingSettings.syncSettledPanel({ target: "agent-list", revision: 1 });
    completingSettings.beginSidebarVisit(origin);
    const immediateAdapter = createTestNavigationAdapter();
    const detachImmediate = attachSettingsRootBackGuard({
      isWebPlatform: false,
      isRoot: true,
      isCompact: true,
      navigation: immediateAdapter.navigation,
      onRequestClose: () =>
        completingSettings.beginSidebarClose({
          panel: { target: "agent-list", revision: 1 },
          openSidebar: () => 2,
        }),
      onNavigateToWorkspace: (destination) => navigated.push(destination),
    });
    expect(immediateAdapter.emitBeforeRemove("GO_BACK")).toBe(true);
    expect(completingSettings.store.getState().sidebarReturn?.phase).toBe("completing");
    expect(navigated).toEqual([origin]);
    expect(immediateAdapter.emitBeforeRemove("GO_BACK")).toBe(false);
    expect(
      shouldDisableSettingsNativeBackSwipe({
        isWebPlatform: false,
        isRoot: true,
        isCompact: true,
        sidebarReturn: completingSettings.store.getState().sidebarReturn,
      }),
    ).toBe(false);

    syncSettingsNativeBackSwipeGesture({
      isWebPlatform: false,
      isRoot: true,
      disableNativeBackSwipe: false,
      navigation: adapter.navigation,
    });
    expect(adapter.getOptions().gestureEnabled).toBeUndefined();

    detachBack();
    detachImmediate();
  });

  it("does not guard detail screens, wide layouts, or web", () => {
    const adapter = createTestNavigationAdapter();
    for (const input of [
      { isWebPlatform: true, isRoot: true, isCompact: true },
      { isWebPlatform: false, isRoot: false, isCompact: true },
      { isWebPlatform: false, isRoot: true, isCompact: false },
    ]) {
      const detach = attachSettingsRootBackGuard({
        ...input,
        navigation: adapter.navigation,
        onRequestClose: () => ({ kind: "none" }),
        onNavigateToWorkspace: () => {},
      });
      expect(adapter.beforeRemoveListenerCount()).toBe(0);
      expect(
        shouldDisableSettingsNativeBackSwipe({
          ...input,
          sidebarReturn: { workspace: origin, phase: "open" },
        }),
      ).toBe(false);
      detach();
    }
  });
});
