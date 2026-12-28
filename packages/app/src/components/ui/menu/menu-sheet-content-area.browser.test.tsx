import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Dimensions, Text } from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";

vi.mock("@gorhom/bottom-sheet", async () => {
  const { createGorhomSheetPassthrough } =
    await import("@/components/ui/isolated-bottom-sheet-modal/testing/gorhom-passthrough");
  return createGorhomSheetPassthrough(420);
});

import { CoreRegistriesProvider } from "@/core-actions/testing";
import { i18n } from "@/i18n/i18next";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { MenuRoot, MenuSurface, MenuTrigger } from "./index";

beforeEach(() => vi.stubGlobal("React", React));

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(async () => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  container?.remove();
  container = null;
  if (window.innerWidth !== 1280 || window.innerHeight !== 800) {
    await page.viewport(1280, 800);
  }
  vi.unstubAllGlobals();
});

const getWindowWidth = () => Dimensions.get("window").width;

function ChildInsetsProbe() {
  const insets = useSafeAreaInsets();
  return <Text testID="menu-sheet-child-insets">{JSON.stringify(insets)}</Text>;
}

function MenuSheetTestProviders({
  insets,
  children,
}: {
  insets: { top: number; right: number; bottom: number; left: number };
  children: ReactNode;
}) {
  return (
    <I18nextProvider i18n={i18n}>
      <SafeAreaInsetsContext.Provider value={insets}>
        <ViewportProvider>
          <CoreRegistriesProvider>{children}</CoreRegistriesProvider>
        </ViewportProvider>
      </SafeAreaInsetsContext.Provider>
    </I18nextProvider>
  );
}

describe("MenuSheetSurface content-area clamping on folded Duo", () => {
  for (const pose of [
    {
      name: "folded portrait (466x678, right inset 84)",
      width: 466,
      height: 678,
      insets: { top: 26, right: 84, bottom: 26, left: 0 },
      contentArea: { x: 0, width: 382 },
    },
    {
      name: "folded landscape (678x466, left inset 84)",
      width: 678,
      height: 466,
      insets: { top: 26, right: 0, bottom: 26, left: 84 },
      contentArea: { x: 84, width: 594 },
    },
  ]) {
    it(`keeps MenuSheetScrollView content inside contentArea and zeroes descendant side insets on ${pose.name}`, async () => {
      await page.viewport(pose.width, pose.height);
      await expect.poll(getWindowWidth).toBe(pose.width);

      container = document.createElement("div");
      container.style.cssText = `width:${pose.width}px;height:${pose.height}px;display:flex;flex-direction:column;position:relative;`;
      document.body.appendChild(container);
      root = createRoot(container);

      act(() => {
        root!.render(
          <MenuSheetTestProviders insets={pose.insets}>
            <MenuRoot compactMode="sheet" open>
              <MenuTrigger testID="duo-open-sheet" accessibilityLabel="Open sheet">
                <Text>Open</Text>
              </MenuTrigger>
              <MenuSurface sheetTitle="Actions" testID="duo-sheet-menu">
                <Text testID="duo-sheet-item">Workspace action row</Text>
                <ChildInsetsProbe />
              </MenuSurface>
            </MenuRoot>
          </MenuSheetTestProviders>,
        );
      });

      await expect
        .poll(() => {
          const el = document.querySelector('[data-testid="duo-sheet-item"]');
          return el instanceof HTMLElement && el.getBoundingClientRect().width > 0;
        })
        .toBe(true);

      const item = document.querySelector('[data-testid="duo-sheet-item"]') as HTMLElement;
      const rect = item.getBoundingClientRect();
      expect(rect.left).toBeGreaterThanOrEqual(pose.contentArea.x);
      expect(rect.right).toBeLessThanOrEqual(pose.contentArea.x + pose.contentArea.width);

      const childInsets = JSON.parse(
        document.querySelector('[data-testid="menu-sheet-child-insets"]')?.textContent ?? "null",
      );
      expect(childInsets).toEqual({
        top: pose.insets.top,
        bottom: pose.insets.bottom,
        left: 0,
        right: 0,
      });
    });

    it(`preserves zeroed bottom and side insets inside MenuSheetCanvasBody (scrollable=false) on ${pose.name}`, async () => {
      await page.viewport(pose.width, pose.height);
      await expect.poll(getWindowWidth).toBe(pose.width);

      container = document.createElement("div");
      container.style.cssText = `width:${pose.width}px;height:${pose.height}px;display:flex;flex-direction:column;position:relative;`;
      document.body.appendChild(container);
      root = createRoot(container);

      act(() => {
        root!.render(
          <MenuSheetTestProviders insets={pose.insets}>
            <MenuRoot compactMode="sheet" open>
              <MenuTrigger testID="duo-open-raw-sheet" accessibilityLabel="Open raw sheet">
                <Text>Open</Text>
              </MenuTrigger>
              <MenuSurface scrollable={false} sheetTitle="Actions" testID="duo-raw-sheet-menu">
                <Text testID="duo-raw-sheet-item">Custom canvas body</Text>
                <ChildInsetsProbe />
              </MenuSurface>
            </MenuRoot>
          </MenuSheetTestProviders>,
        );
      });

      await expect
        .poll(() => {
          const el = document.querySelector('[data-testid="duo-raw-sheet-item"]');
          return el instanceof HTMLElement && el.getBoundingClientRect().width > 0;
        })
        .toBe(true);

      const item = document.querySelector('[data-testid="duo-raw-sheet-item"]') as HTMLElement;
      const rect = item.getBoundingClientRect();
      expect(rect.left).toBeGreaterThanOrEqual(pose.contentArea.x);
      expect(rect.right).toBeLessThanOrEqual(pose.contentArea.x + pose.contentArea.width);

      const childInsets = JSON.parse(
        document.querySelector('[data-testid="menu-sheet-child-insets"]')?.textContent ?? "null",
      );
      expect(childInsets).toEqual({
        top: pose.insets.top,
        bottom: 0,
        left: 0,
        right: 0,
      });
    });
  }
});
