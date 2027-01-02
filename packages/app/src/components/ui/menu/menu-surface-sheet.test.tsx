/**
 * @vitest-environment jsdom
 */
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Text, View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { PointerCapabilitiesProvider } from "@/hooks/pointer-capabilities";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { createControllablePointerSource } from "@/test/pointer-capabilities";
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

import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "../context-menu";
import { MenuItem, MenuRoot, MenuSurface, MenuTrigger } from "./index";

const SAFE_AREA = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 0, right: 0, bottom: 0, left: 0 },
};

describe("MenuSurface sheet lazy mount lifecycle", () => {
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

  it("mounts only on open, stays mounted until onDismiss, and supports reopen and panel deactivation", () => {
    const onOpenChange = vi.fn();
    let setActive!: (active: boolean) => void;
    let setOpen!: (open: boolean) => void;

    function Harness() {
      const [active, updateActive] = useState(true);
      const [open, updateOpen] = useState(false);
      setActive = updateActive;
      setOpen = (next: boolean) => {
        onOpenChange(next);
        updateOpen(next);
      };
      return (
        <I18nextProvider i18n={i18n}>
          <SafeAreaProvider initialMetrics={SAFE_AREA}>
            <CoreRegistriesProvider>
              <RetainedPanelActivity active={active}>
                <MenuRoot open={open} onOpenChange={setOpen} compactMode="sheet">
                  <MenuTrigger testID="trigger" accessibilityLabel="Open">
                    <Text>Open</Text>
                  </MenuTrigger>
                  <MenuSurface sheetTitle="Menu" testID="menu-sheet">
                    <MenuItem testID="item">Item</MenuItem>
                  </MenuSurface>
                </MenuRoot>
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
    act(() => setOpen(true));
    expect(sheetRecorder.stats).toEqual({ mounts: 1, unmounts: 0, events: ["present"] });
    act(() => sheetRecorder.emitChange(0));

    // Close via open=false: stays mounted while dismissing until Gorhom fires onDismiss.
    act(() => setOpen(false));
    expect(sheetRecorder.stats).toEqual({
      mounts: 1,
      unmounts: 0,
      events: ["present", "dismiss"],
    });

    act(() => sheetRecorder.emitDismiss());
    expect(sheetRecorder.stats).toEqual({
      mounts: 1,
      unmounts: 1,
      events: ["present", "dismiss"],
    });

    // Reopen: mounts fresh and presents again.
    act(() => setOpen(true));
    expect(sheetRecorder.stats).toEqual({
      mounts: 2,
      unmounts: 1,
      events: ["present", "dismiss", "present"],
    });
    act(() => sheetRecorder.emitChange(0));

    // Backdrop/gesture dismiss while open=true: notifies onOpenChange(false) and unmounts.
    onOpenChange.mockClear();
    act(() => sheetRecorder.emitDismiss());
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(sheetRecorder.stats).toEqual({
      mounts: 2,
      unmounts: 2,
      events: ["present", "dismiss", "present"],
    });

    // Reopen then deactivate retained panel: closes and unmounts immediately.
    act(() => setOpen(true));
    expect(sheetRecorder.stats.mounts).toBe(3);
    expect(container.querySelector("[data-portal-probe]")?.textContent).toContain("Item");
    act(() => setActive(false));
    expect(sheetRecorder.stats.unmounts).toBe(3);
    expect(container.querySelector("[data-portal-probe]")?.textContent).toBe("");
  });

  it("skips mounting ContextMenuContent and disables contextmenu trigger on touch-only web when enabledOnMobile={false}", () => {
    const pointerControl = createControllablePointerSource();
    pointerControl.setPointerMode("touch");
    const contentMounts = vi.fn();
    const onOpenChange = vi.fn();
    function Probe() {
      React.useEffect(() => {
        contentMounts();
      }, []);
      return <ContextMenuItem>Edit</ContextMenuItem>;
    }
    const renderTouchMenu = (menu: React.ReactElement) =>
      act(() =>
        root.render(
          <I18nextProvider i18n={i18n}>
            <SafeAreaProvider initialMetrics={SAFE_AREA}>
              <CoreRegistriesProvider>
                <PointerCapabilitiesProvider value={pointerControl.source}>
                  {menu}
                </PointerCapabilitiesProvider>
              </CoreRegistriesProvider>
            </SafeAreaProvider>
          </I18nextProvider>,
        ),
      );

    renderTouchMenu(
      <ContextMenu onOpenChange={onOpenChange}>
        <View>
          <ContextMenuTrigger enabledOnMobile={false} testID="project-row-trigger">
            <Text>Project row</Text>
          </ContextMenuTrigger>
        </View>
        <ContextMenuContent>
          <Probe />
        </ContextMenuContent>
      </ContextMenu>,
    );

    expect(sheetRecorder.stats).toEqual({ mounts: 0, unmounts: 0, events: [] });
    expect(contentMounts).not.toHaveBeenCalled();

    const disabledTrigger = container.querySelector('[data-testid="project-row-trigger"]');
    expect(disabledTrigger).not.toBeNull();
    let cancelled = false;
    act(() => {
      const event = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 32,
        clientY: 48,
      });
      cancelled = !disabledTrigger!.dispatchEvent(event);
    });
    expect(cancelled).toBe(false);
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(sheetRecorder.stats).toEqual({ mounts: 0, unmounts: 0, events: [] });

    // Enabled mobile context menu still opens on contextmenu and mounts lazily.
    onOpenChange.mockClear();
    renderTouchMenu(
      <ContextMenu onOpenChange={onOpenChange}>
        <ContextMenuTrigger testID="file-row-trigger">
          <Text>File row</Text>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <Probe />
        </ContextMenuContent>
      </ContextMenu>,
    );

    const enabledTrigger = container.querySelector('[data-testid="file-row-trigger"]');
    expect(enabledTrigger).not.toBeNull();
    act(() => {
      const event = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 40,
        clientY: 60,
      });
      cancelled = !enabledTrigger!.dispatchEvent(event);
    });
    expect(cancelled).toBe(true);
    expect(onOpenChange).toHaveBeenCalledWith(true);
    expect(sheetRecorder.stats).toEqual({ mounts: 1, unmounts: 0, events: ["present"] });
  });
});
