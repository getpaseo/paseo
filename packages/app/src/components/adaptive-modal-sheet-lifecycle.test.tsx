/**
 * @vitest-environment jsdom
 */
import React, { act, useCallback, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Text } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { PortalProbe, sheetRecorder } from "@/test/recording-bottom-sheet";

vi.mock("@gorhom/portal", async () => (await import("@/test/recording-bottom-sheet")).portalModule);
vi.mock(
  "@gorhom/bottom-sheet",
  async () => (await import("@/test/recording-bottom-sheet")).bottomSheetModule,
);

vi.mock("@/constants/layout", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/constants/layout")>();
  return {
    ...actual,
    useIsCompactFormFactor: () => true,
  };
});

import { AdaptiveModalSheet } from "./adaptive-modal-sheet";

const SAFE_AREA = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 0, right: 0, bottom: 0, left: 0 },
};

describe("AdaptiveModalSheet lazy mount lifecycle", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("React", React);
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    sheetRecorder.reset();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it.each([false, true])("reopens at the requested stop (expanded: %s)", (expanded) => {
    const onClose = vi.fn();
    const onDismiss = vi.fn();
    let setActive!: (active: boolean) => void;
    let setVisible!: (visible: boolean) => void;

    function Harness() {
      const [active, updateActive] = useState(true);
      const [visible, updateVisible] = useState(false);
      setActive = updateActive;
      setVisible = updateVisible;
      const handleClose = useCallback(() => {
        onClose();
        updateVisible(false);
      }, []);
      return (
        <I18nextProvider i18n={i18n}>
          <SafeAreaProvider initialMetrics={SAFE_AREA}>
            <CoreRegistriesProvider>
              <RetainedPanelActivity active={active}>
                <AdaptiveModalSheet
                  initiallyExpanded={expanded}
                  visible={visible}
                  onClose={handleClose}
                  onDismiss={onDismiss}
                  contextBridge={null}
                  testID="test-sheet"
                >
                  <Text>Body</Text>
                </AdaptiveModalSheet>
              </RetainedPanelActivity>
              <PortalProbe />
            </CoreRegistriesProvider>
          </SafeAreaProvider>
        </I18nextProvider>
      );
    }

    act(() => root.render(<Harness />));

    // Closed initially: BottomSheetModal must not mount.
    expect(sheetRecorder.stats).toEqual({ mounts: 0, unmounts: 0, events: [] });

    // Open: mounts once and presents.
    act(() => setVisible(true));
    expect(sheetRecorder.stats).toEqual({ mounts: 1, unmounts: 0, events: ["present"] });
    expect(container.querySelector("[data-portal-probe]")?.textContent).toContain("Body");
    expect(sheetRecorder.initialIndex).toBe(expanded ? 1 : 0);
    if (expanded) act(() => sheetRecorder.emitChange(1));
    act(() => sheetRecorder.emitChange(0));

    // Close: stays mounted while dismissing until onDismiss fires.
    act(() => setVisible(false));
    expect(sheetRecorder.stats).toEqual({
      mounts: 1,
      unmounts: 0,
      events: ["present", "dismiss"],
    });
    expect(onDismiss).not.toHaveBeenCalled();

    act(() => sheetRecorder.emitDismiss());
    expect(sheetRecorder.stats).toEqual({
      mounts: 1,
      unmounts: 1,
      events: ["present", "dismiss"],
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(container.querySelector("[data-portal-probe]")?.textContent).toBe("");

    // Reopen and dismiss via gesture/backdrop while visible=true.
    act(() => setVisible(true));
    expect(sheetRecorder.stats.mounts).toBe(2);
    expect(sheetRecorder.initialIndex).toBe(expanded ? 1 : 0);
    act(() => sheetRecorder.emitChange(0));
    act(() => sheetRecorder.emitDismiss());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(2);
    expect(sheetRecorder.stats.unmounts).toBe(2);

    // Reopen then deactivate retained panel: closes, completes dismissal, and unmounts.
    act(() => setVisible(true));
    expect(sheetRecorder.stats.mounts).toBe(3);
    act(() => setActive(false));
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(onDismiss).toHaveBeenCalledTimes(3);
    expect(sheetRecorder.stats.unmounts).toBe(3);
    expect(container.querySelector("[data-portal-probe]")?.textContent).toBe("");
  });

  it("invokes onClose without auto-dismissing on Back when preventAutoDismiss is true", async () => {
    const { systemBackPress } = await import("@/components/ui/isolated-bottom-sheet-modal");
    const listeners: (() => boolean)[] = [];
    const spy = vi.spyOn(systemBackPress, "subscribe").mockImplementation((fn) => {
      listeners.push(fn);
      return () => void listeners.splice(listeners.indexOf(fn), 1);
    });
    const onClose = vi.fn();
    let allow = false;
    function Guarded() {
      const [visible, setVisible] = useState(true);
      const close = useCallback(() => {
        onClose();
        if (allow) setVisible(false);
      }, []);
      return (
        <I18nextProvider i18n={i18n}>
          <SafeAreaProvider initialMetrics={SAFE_AREA}>
            <CoreRegistriesProvider>
              <AdaptiveModalSheet
                visible={visible}
                onClose={close}
                preventAutoDismiss
                contextBridge={null}
              >
                <Text>Dirty body</Text>
              </AdaptiveModalSheet>
              <PortalProbe />
            </CoreRegistriesProvider>
          </SafeAreaProvider>
        </I18nextProvider>
      );
    }
    try {
      act(() => root.render(<Guarded />));
      act(() => sheetRecorder.emitChange(0));
      act(() => expect(listeners.at(-1)?.()).toBe(true));
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(sheetRecorder.stats.events).toEqual(["present"]);
      expect(container.querySelector("[data-portal-probe]")?.textContent).toContain("Dirty body");
      allow = true;
      act(() => expect(listeners.at(-1)?.()).toBe(true));
      expect(onClose).toHaveBeenCalledTimes(2);
      expect(sheetRecorder.stats.events).toEqual(["present", "dismiss"]);
    } finally {
      spy.mockRestore();
    }
  });
});
