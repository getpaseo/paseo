/**
 * @vitest-environment jsdom
 */
import React, { act, useImperativeHandle, useState, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Text, View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { RetainedPanelActivity } from "@/components/retained-panel";

const sheetHarness = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let portalNode: React.ReactNode = null;
  let mounts = 0;
  let unmounts = 0;
  const events: Array<"present" | "dismiss"> = [];
  let latestOnChange: ((index: number) => void) | undefined;
  let latestOnDismiss: (() => void) | undefined;

  return {
    putPortal(next: React.ReactNode) {
      portalNode = next;
      for (const listener of listeners) listener();
    },
    readPortal: () => portalNode,
    subscribePortal(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    recordMount() {
      mounts += 1;
    },
    recordUnmount() {
      unmounts += 1;
    },
    recordEvent(type: "present" | "dismiss") {
      events.push(type);
    },
    setCallbacks(
      onChange: ((index: number) => void) | undefined,
      onDismiss: (() => void) | undefined,
    ) {
      latestOnChange = onChange;
      latestOnDismiss = onDismiss;
    },
    emitChange(index: number) {
      latestOnChange?.(index);
    },
    emitDismiss() {
      portalNode = null;
      for (const listener of listeners) listener();
      latestOnDismiss?.();
    },
    get stats() {
      return { mounts, unmounts, events: [...events] };
    },
    reset() {
      portalNode = null;
      listeners.clear();
      mounts = 0;
      unmounts = 0;
      events.length = 0;
      latestOnChange = undefined;
      latestOnDismiss = undefined;
    },
  };
});

vi.mock("@gorhom/portal", () => ({
  Portal: ({ children }: { children?: React.ReactNode }) => {
    React.useEffect(() => {
      sheetHarness.putPortal(children);
    }, [children]);
    return null;
  },
  PortalHost: () => null,
  PortalProvider: ({ children }: { children?: React.ReactNode }) => children,
}));

vi.mock("@gorhom/bottom-sheet", async () => {
  const { Portal } = await import("@gorhom/portal");
  const noop = () => {};
  const shared = (value: unknown) => ({ get: () => value, value, modify: noop });
  return {
    KEYBOARD_STATUS: { SHOWN: "SHOWN" },
    BottomSheetModalProvider: ({ children }: { children?: React.ReactNode }) => children,
    BottomSheetBackdrop: () => null,
    BottomSheetHandle: () => null,
    BottomSheetScrollView: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
    BottomSheetModal: React.forwardRef(
      (
        {
          children,
          onChange,
          onDismiss,
        }: {
          children?: React.ReactNode;
          onChange?: (index: number) => void;
          onDismiss?: () => void;
        },
        ref,
      ) => {
        const [presented, setPresented] = useState(false);
        sheetHarness.setCallbacks(onChange, onDismiss);
        React.useEffect(() => {
          sheetHarness.recordMount();
          return () => sheetHarness.recordUnmount();
        }, []);
        useImperativeHandle(
          ref,
          () => ({
            present: () => {
              sheetHarness.recordEvent("present");
              setPresented(true);
            },
            dismiss: () => {
              sheetHarness.recordEvent("dismiss");
              setPresented(false);
            },
            snapToIndex: noop,
            snapToPosition: noop,
            expand: noop,
            collapse: noop,
            close: noop,
            forceClose: noop,
          }),
          [],
        );
        return presented ? <Portal>{children}</Portal> : null;
      },
    ),
    useBottomSheetInternal: () => ({
      animatedDetentsState: shared({ detents: [0] }),
      animatedKeyboardState: shared({ heightWithinContainer: 0, status: "HIDDEN" }),
      animatedLayoutState: shared({ containerHeight: 844, handleHeight: 24 }),
      animatedPosition: shared(0),
      enableDynamicSizing: true,
    }),
    useBottomSheetModal: () => ({ dismiss: noop }),
    useBottomSheet: () => ({ close: noop }),
  };
});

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

function PortalProbe() {
  const node = useSyncExternalStore(
    sheetHarness.subscribePortal,
    sheetHarness.readPortal,
    sheetHarness.readPortal,
  );
  return <div data-portal-probe>{node}</div>;
}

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
    sheetHarness.reset();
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
    expect(sheetHarness.stats).toEqual({ mounts: 0, unmounts: 0, events: [] });

    // Open: mounts once and presents.
    act(() => setOpen(true));
    expect(sheetHarness.stats).toEqual({ mounts: 1, unmounts: 0, events: ["present"] });
    act(() => sheetHarness.emitChange(0));

    // Close via open=false: stays mounted while dismissing until Gorhom fires onDismiss.
    act(() => setOpen(false));
    expect(sheetHarness.stats).toEqual({
      mounts: 1,
      unmounts: 0,
      events: ["present", "dismiss"],
    });

    act(() => sheetHarness.emitDismiss());
    expect(sheetHarness.stats).toEqual({
      mounts: 1,
      unmounts: 1,
      events: ["present", "dismiss"],
    });

    // Reopen: mounts fresh and presents again.
    act(() => setOpen(true));
    expect(sheetHarness.stats).toEqual({
      mounts: 2,
      unmounts: 1,
      events: ["present", "dismiss", "present"],
    });
    act(() => sheetHarness.emitChange(0));

    // Backdrop/gesture dismiss while open=true: notifies onOpenChange(false) and unmounts.
    onOpenChange.mockClear();
    act(() => sheetHarness.emitDismiss());
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(sheetHarness.stats).toEqual({
      mounts: 2,
      unmounts: 2,
      events: ["present", "dismiss", "present"],
    });

    // Reopen then deactivate retained panel: closes and unmounts immediately.
    act(() => setOpen(true));
    expect(sheetHarness.stats.mounts).toBe(3);
    act(() => setActive(false));
    expect(sheetHarness.stats.unmounts).toBe(3);
  });

  it("skips mounting ContextMenuContent and disables contextmenu trigger on touch-only web when enabledOnMobile={false}", () => {
    const contentMounts = vi.fn();
    const onOpenChange = vi.fn();
    function Probe() {
      React.useEffect(() => {
        contentMounts();
      }, []);
      return <ContextMenuItem>Edit</ContextMenuItem>;
    }

    act(() =>
      root.render(
        <I18nextProvider i18n={i18n}>
          <SafeAreaProvider initialMetrics={SAFE_AREA}>
            <CoreRegistriesProvider>
              <ContextMenu onOpenChange={onOpenChange}>
                <View>
                  <ContextMenuTrigger enabledOnMobile={false} testID="project-row-trigger">
                    <Text>Project row</Text>
                  </ContextMenuTrigger>
                </View>
                <ContextMenuContent>
                  <Probe />
                </ContextMenuContent>
              </ContextMenu>
            </CoreRegistriesProvider>
          </SafeAreaProvider>
        </I18nextProvider>,
      ),
    );

    expect(sheetHarness.stats).toEqual({ mounts: 0, unmounts: 0, events: [] });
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
    expect(sheetHarness.stats).toEqual({ mounts: 0, unmounts: 0, events: [] });

    // Enabled mobile context menu still opens on contextmenu and mounts lazily.
    onOpenChange.mockClear();
    act(() =>
      root.render(
        <I18nextProvider i18n={i18n}>
          <SafeAreaProvider initialMetrics={SAFE_AREA}>
            <CoreRegistriesProvider>
              <ContextMenu onOpenChange={onOpenChange}>
                <ContextMenuTrigger testID="file-row-trigger">
                  <Text>File row</Text>
                </ContextMenuTrigger>
                <ContextMenuContent>
                  <Probe />
                </ContextMenuContent>
              </ContextMenu>
            </CoreRegistriesProvider>
          </SafeAreaProvider>
        </I18nextProvider>,
      ),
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
    expect(sheetHarness.stats).toEqual({ mounts: 1, unmounts: 0, events: ["present"] });
  });
});
