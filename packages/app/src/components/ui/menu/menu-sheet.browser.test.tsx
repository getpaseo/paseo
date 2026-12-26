import { MenuOverlay } from "./menu-overlay";
import { requestTerminalAutofocus } from "@/components/terminal-autofocus";
import React, { act, useCallback, useEffect, useState, type ReactNode } from "react";
import { BottomSheetModalProvider } from "@gorhom/bottom-sheet";
import { PortalHost, PortalProvider } from "@gorhom/portal";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Dimensions, Text } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { DragProvider } from "@/dnd";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { i18n } from "@/i18n/i18next";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "../context-menu";
import { MenuRoot, MenuSurface, MenuTrigger } from "./index";

beforeEach(() => vi.stubGlobal("React", React));

const SAFE_AREA = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 0, right: 0, bottom: 0, left: 0 },
};
const NOOP = () => {};

interface ProbeTracker {
  mounts: number;
  unmounts: number;
  active: boolean;
}

const CLOSED_SHEET_TRACKER: ProbeTracker = { mounts: 0, unmounts: 0, active: false };
const CLOSED_MODAL_TRACKER: ProbeTracker = { mounts: 0, unmounts: 0, active: false };
const DESKTOP_MODAL_TRACKER: ProbeTracker = { mounts: 0, unmounts: 0, active: false };

function resetTracker(tracker: ProbeTracker) {
  tracker.mounts = 0;
  tracker.unmounts = 0;
  tracker.active = false;
}

function MountProbe({ tracker, label }: { tracker: ProbeTracker; label: string }) {
  useEffect(() => {
    tracker.mounts += 1;
    tracker.active = true;
    return () => {
      tracker.unmounts += 1;
      tracker.active = false;
    };
  }, [tracker]);
  return <Text>{label}</Text>;
}

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

const mounted: Mounted[] = [];

function TestSheetProviders({ children }: { children: ReactNode }) {
  return (
    <I18nextProvider i18n={i18n}>
      <SafeAreaProvider initialMetrics={SAFE_AREA}>
        <ViewportProvider>
          <CoreRegistriesProvider>{children}</CoreRegistriesProvider>
        </ViewportProvider>
      </SafeAreaProvider>
    </I18nextProvider>
  );
}

function mount(node: ReactNode, panelActive = true): HTMLDivElement {
  const container = document.createElement("div");
  container.style.cssText =
    "width:390px;height:844px;display:flex;flex-direction:column;position:relative;";
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      <TestSheetProviders>
        <PortalProvider shouldAddRootHost={false}>
          <DragProvider>
            <BottomSheetModalProvider>
              <RetainedPanelActivity active={panelActive}>{node}</RetainedPanelActivity>
              <PortalHost name="bottom-sheet" />
            </BottomSheetModalProvider>
            <PortalHost name="root" />
          </DragProvider>
        </PortalProvider>
      </TestSheetProviders>,
    ),
  );
  mounted.push({ root, container });
  return container;
}

afterEach(() => {
  resetTracker(CLOSED_SHEET_TRACKER);
  resetTracker(CLOSED_MODAL_TRACKER);
  resetTracker(DESKTOP_MODAL_TRACKER);
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
});

describe("lazy sheet & modal presentation mounting in Chromium", () => {
  it("does not mount MenuSurface sheet content or AdaptiveModalSheet content while closed on compact viewport", async () => {
    await page.viewport(390, 844);
    await expect.poll(() => Dimensions.get("window").width).toBe(390);

    mount(
      <>
        <MenuRoot compactMode="sheet">
          <MenuTrigger testID="open-sheet" accessibilityLabel="Open sheet">
            <Text>Open</Text>
          </MenuTrigger>
          <MenuSurface sheetTitle="Actions" testID="sheet-menu">
            <MountProbe tracker={CLOSED_SHEET_TRACKER} label="Sheet action" />
          </MenuSurface>
        </MenuRoot>
        <AdaptiveModalSheet visible={false} onClose={NOOP} contextBridge={null} testID="modal">
          <MountProbe tracker={CLOSED_MODAL_TRACKER} label="Modal body" />
        </AdaptiveModalSheet>
      </>,
    );

    expect(CLOSED_SHEET_TRACKER).toEqual({ mounts: 0, unmounts: 0, active: false });
    expect(CLOSED_MODAL_TRACKER).toEqual({ mounts: 0, unmounts: 0, active: false });
    expect(document.querySelector('[data-testid="sheet-menu"]')).toBeNull();
    expect(document.querySelector('[data-testid="modal"]')).toBeNull();
  });

  it("lazy-mounts AdaptiveModalSheet on desktop web open and unmounts after exit", async () => {
    await page.viewport(1280, 800);
    await expect.poll(() => Dimensions.get("window").width).toBe(1280);

    let setVisible!: (next: boolean) => void;
    const onDismiss = vi.fn();

    function Harness() {
      const [visible, updateVisible] = useState(false);
      setVisible = updateVisible;
      const handleClose = useCallback(() => updateVisible(false), []);
      return (
        <AdaptiveModalSheet
          visible={visible}
          onClose={handleClose}
          onDismiss={onDismiss}
          contextBridge={null}
          testID="desktop-modal"
        >
          <MountProbe tracker={DESKTOP_MODAL_TRACKER} label="Desktop modal body" />
        </AdaptiveModalSheet>
      );
    }

    mount(<Harness />);

    expect(DESKTOP_MODAL_TRACKER).toEqual({ mounts: 0, unmounts: 0, active: false });
    expect(document.querySelector('[data-testid="desktop-modal"]')).toBeNull();

    act(() => setVisible(true));
    await expect
      .poll(() => document.querySelector('[data-testid="desktop-modal"]') !== null)
      .toBe(true);
    expect(DESKTOP_MODAL_TRACKER).toEqual({ mounts: 1, unmounts: 0, active: true });

    act(() => setVisible(false));
    await expect.poll(() => onDismiss.mock.calls.length).toBe(1);
    await expect.poll(() => DESKTOP_MODAL_TRACKER.active).toBe(false);
    expect(DESKTOP_MODAL_TRACKER).toEqual({ mounts: 1, unmounts: 1, active: false });
    expect(document.querySelector('[data-testid="desktop-modal"]')).toBeNull();
  });

  it("keeps desktop ContextMenu working on right-click even when enabledOnMobile={false}", async () => {
    await page.viewport(1280, 800);
    await expect.poll(() => Dimensions.get("window").width).toBe(1280);

    mount(
      <ContextMenu enabledOnMobile={false}>
        <ContextMenuTrigger testID="desktop-ctx-trigger">
          <Text>Workspace row</Text>
        </ContextMenuTrigger>
        <ContextMenuContent testID="desktop-ctx-menu">
          <ContextMenuItem testID="desktop-ctx-item">Rename</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>,
    );

    const trigger = document.querySelector('[data-testid="desktop-ctx-trigger"]');
    if (!(trigger instanceof HTMLElement)) throw new Error("desktop-ctx-trigger missing");
    const rect = trigger.getBoundingClientRect();

    act(() => {
      trigger.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: rect.left + 8,
          clientY: rect.top + 8,
        }),
      );
    });

    await expect
      .poll(() => document.querySelector('[data-testid="desktop-ctx-item"]') !== null)
      .toBe(true);
  });
});

it("returns focus to the terminal after a dialog opens and closes its menu", async () => {
  await page.viewport(1280, 800);
  await expect.poll(() => Dimensions.get("window").width).toBe(1280);
  function DialogWithMenu() {
    const [visible, setVisible] = useState(true);
    const [menu, setMenu] = useState(false);
    const openMenu = useCallback(() => setMenu(true), []);
    const closeMenu = useCallback(() => setMenu(false), []);
    const closeDialog = useCallback(() => setVisible(false), []);
    return (
      <AdaptiveModalSheet visible={visible} onClose={closeDialog} contextBridge={null}>
        <button type="button" onClick={openMenu}>
          Open menu
        </button>
        <MenuOverlay visible={menu} onClose={closeMenu}>
          <button type="button" onClick={closeMenu}>
            Close menu
          </button>
        </MenuOverlay>
        <button type="button" onClick={closeDialog}>
          Close dialog
        </button>
      </AdaptiveModalSheet>
    );
  }
  mount(<DialogWithMenu />);
  const trigger = page.getByRole("button", { name: "Open menu" });
  await expect.element(trigger).toBeVisible();
  trigger.element().focus();
  let requests = 0;
  const cancel = requestTerminalAutofocus(() => requests++);
  try {
    await trigger.click();
    const item = page.getByRole("button", { name: "Close menu" });
    await expect.element(item).toHaveFocus();
    await item.click();
    await expect.element(trigger).toHaveFocus();
    expect(requests).toBe(0);
    await page.getByRole("button", { name: "Close dialog" }).click();
    await expect.poll(() => requests).toBe(1);
  } finally {
    cancel?.();
  }
});
