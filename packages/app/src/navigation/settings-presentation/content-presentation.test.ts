import { describe, expect, it } from "vitest";
import {
  attachSettingsNativeTransitions,
  attachSettingsRootBackGuard,
  presentSettingsWebContent,
  type SettingsBeforeRemoveEvent,
  type SettingsTransitionEvent,
} from "./content-presentation";

function createTestNavigationAdapter() {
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
    transitionListenerCount: (event: "transitionStart" | "transitionEnd") =>
      transitionListeners[event].size,
    beforeRemoveListenerCount: () => beforeRemoveListeners.size,
    navigation: {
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

  it("opens the sidebar over compact native Settings root on Back when closed", () => {
    const adapter = createTestNavigationAdapter();
    let sidebarOpen = false;
    let openCalls = 0;
    const detachBack = attachSettingsRootBackGuard({
      isWebPlatform: false,
      isRoot: true,
      isCompact: true,
      canOpenSidebar: true,
      navigation: adapter.navigation,
      isSidebarOpen: () => sidebarOpen,
      onOpenSidebar: () => {
        openCalls += 1;
        sidebarOpen = true;
      },
    });

    expect(adapter.emitBeforeRemove("NAVIGATE")).toBe(false);
    expect(adapter.emitBeforeRemove("POP_TO")).toBe(false);
    expect(openCalls).toBe(0);

    expect(adapter.emitBeforeRemove("GO_BACK")).toBe(true);
    expect(openCalls).toBe(1);
    expect(sidebarOpen).toBe(true);

    // When the sidebar is already open, beforeRemove does not block removal.
    expect(adapter.emitBeforeRemove("POP")).toBe(false);
    expect(openCalls).toBe(1);

    sidebarOpen = false;
    expect(adapter.emitBeforeRemove("POP")).toBe(true);
    expect(openCalls).toBe(2);

    detachBack();
  });

  it("does not guard detail screens, wide layouts, hostless state, or web", () => {
    const adapter = createTestNavigationAdapter();
    for (const input of [
      { isWebPlatform: true, isRoot: true, isCompact: true, canOpenSidebar: true },
      { isWebPlatform: false, isRoot: false, isCompact: true, canOpenSidebar: true },
      { isWebPlatform: false, isRoot: true, isCompact: false, canOpenSidebar: true },
      { isWebPlatform: false, isRoot: true, isCompact: true, canOpenSidebar: false },
    ]) {
      const detach = attachSettingsRootBackGuard({
        ...input,
        navigation: adapter.navigation,
        isSidebarOpen: () => false,
        onOpenSidebar: () => {},
      });
      expect(adapter.beforeRemoveListenerCount()).toBe(0);
      detach();
    }
  });
});
