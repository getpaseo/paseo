import React, { act, useCallback, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Dimensions, Text } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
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
import { MenuItem, MenuRoot, MenuSurface, MenuTrigger } from "./index";

beforeEach(() => vi.stubGlobal("React", React));

const SAFE_AREA = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 0, right: 0, bottom: 0, left: 0 },
};
const NOOP = () => {};

interface FiberNode {
  type: unknown;
  child: FiberNode | null;
  sibling: FiberNode | null;
}

function fiberName(type: unknown): string | null {
  if (typeof type === "function") {
    return (type as { displayName?: string }).displayName || type.name || null;
  }
  if (!type || typeof type !== "object") return null;
  const obj = type as { displayName?: string; render?: unknown; type?: unknown };
  return obj.displayName || fiberName(obj.render) || fiberName(obj.type);
}

function countMountedFibers(
  container: HTMLElement,
  targetNames: Set<string>,
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const name of targetNames) counts[name] = 0;

  const rootKey = Object.keys(container).find((k) => k.startsWith("__reactContainer$"));
  if (!rootKey) return counts;
  const fiberRoot = Reflect.get(container, rootKey) as {
    stateNode?: { current?: FiberNode };
  } | null;
  const rootFiber = fiberRoot?.stateNode?.current ?? (Reflect.get(container, rootKey) as FiberNode);
  if (!rootFiber) return counts;

  const stack: FiberNode[] = [rootFiber];
  while (stack.length > 0) {
    const fiber = stack.pop()!;
    const name = typeof fiber.type === "string" ? null : fiberName(fiber.type);
    if (name && targetNames.has(name)) {
      counts[name] = (counts[name] ?? 0) + 1;
    }
    for (let child = fiber.child; child; child = child.sibling) {
      stack.push(child);
    }
  }
  return counts;
}

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

const mounted: Mounted[] = [];

function mount(node: ReactNode, panelActive = true): HTMLDivElement {
  const container = document.createElement("div");
  container.style.cssText =
    "width:390px;height:844px;display:flex;flex-direction:column;position:relative;";
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      <I18nextProvider i18n={i18n}>
        <SafeAreaProvider initialMetrics={SAFE_AREA}>
          <ViewportProvider>
            <CoreRegistriesProvider>
              <RetainedPanelActivity active={panelActive}>{node}</RetainedPanelActivity>
            </CoreRegistriesProvider>
          </ViewportProvider>
        </SafeAreaProvider>
      </I18nextProvider>,
    ),
  );
  mounted.push({ root, container });
  return container;
}

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
});

describe("lazy sheet & modal presentation mounting in Chromium", () => {
  it("does not mount MenuSheetSurface or AdaptiveModalSheetPresentation while closed on compact viewport", async () => {
    await page.viewport(390, 844);
    await expect.poll(() => Dimensions.get("window").width).toBe(390);

    const targets = new Set([
      "MenuSheetSurface",
      "AdaptiveModalSheetPresentation",
      "IsolatedBottomSheetModal",
    ]);

    const container = mount(
      <>
        <MenuRoot compactMode="sheet">
          <MenuTrigger testID="open-sheet" accessibilityLabel="Open sheet">
            <Text>Open</Text>
          </MenuTrigger>
          <MenuSurface sheetTitle="Actions" testID="sheet-menu">
            <MenuItem>Action</MenuItem>
          </MenuSurface>
        </MenuRoot>
        <AdaptiveModalSheet visible={false} onClose={NOOP} contextBridge={null} testID="modal">
          <Text>Modal body</Text>
        </AdaptiveModalSheet>
      </>,
    );

    expect(countMountedFibers(container, targets)).toEqual({
      MenuSheetSurface: 0,
      AdaptiveModalSheetPresentation: 0,
      IsolatedBottomSheetModal: 0,
    });
  });

  it("lazy-mounts AdaptiveModalSheetPresentation on desktop web open and unmounts after exit", async () => {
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
          <Text>Desktop modal body</Text>
        </AdaptiveModalSheet>
      );
    }

    const targets = new Set(["AdaptiveModalSheetPresentation"]);
    const container = mount(<Harness />);

    expect(countMountedFibers(container, targets)).toEqual({ AdaptiveModalSheetPresentation: 0 });
    expect(document.querySelector('[data-testid="desktop-modal"]')).toBeNull();

    act(() => setVisible(true));
    expect(countMountedFibers(container, targets)).toEqual({ AdaptiveModalSheetPresentation: 1 });
    expect(document.querySelector('[data-testid="desktop-modal"]')).not.toBeNull();

    act(() => setVisible(false));
    await expect.poll(() => onDismiss.mock.calls.length).toBe(1);
    await expect
      .poll(() => countMountedFibers(container, targets))
      .toEqual({ AdaptiveModalSheetPresentation: 0 });
    expect(document.querySelector('[data-testid="desktop-modal"]')).toBeNull();
  });

  it("keeps desktop ContextMenu working on right-click even when enabledOnMobile={false}", async () => {
    await page.viewport(1280, 800);
    await expect.poll(() => Dimensions.get("window").width).toBe(1280);

    mount(
      <ContextMenu>
        <ContextMenuTrigger enabledOnMobile={false} testID="desktop-ctx-trigger">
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
