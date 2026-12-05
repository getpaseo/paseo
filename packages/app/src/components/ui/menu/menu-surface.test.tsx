/**
 * @vitest-environment jsdom
 */
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Dimensions, Text, View } from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useIsInsideBottomSheet } from "@/components/ui/bottom-sheet-scope";

const layoutState = vi.hoisted(() => ({
  compact: true,
  contentHeight: -999,
  maxDynamicContentSize: undefined as number | undefined,
  enableDynamicSizing: undefined as boolean | undefined,
  scrollWrapperMounts: 0,
}));

vi.mock("@/constants/layout", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/constants/layout")>();
  return {
    ...actual,
    useIsCompactFormFactor: () => layoutState.compact,
  };
});

vi.mock("@/components/retained-panel", () => ({
  useRetainedPanelActive: () => true,
}));

vi.mock("@gorhom/bottom-sheet", async () => {
  const react = await import("react");
  const { View: RNView } = await import("react-native");
  const animatedLayoutState = {
    get: () => ({ contentHeight: layoutState.contentHeight }),
    modify(fn: (state: { contentHeight: number }) => { contentHeight: number }) {
      const next = fn({ contentHeight: layoutState.contentHeight });
      layoutState.contentHeight = next.contentHeight;
    },
  };
  return {
    BottomSheetModal: react.forwardRef(
      (
        {
          children,
          maxDynamicContentSize,
          enableDynamicSizing,
        }: {
          children?: ReactNode;
          maxDynamicContentSize?: number;
          enableDynamicSizing?: boolean;
        },
        _ref,
      ) => {
        layoutState.maxDynamicContentSize = maxDynamicContentSize;
        layoutState.enableDynamicSizing = enableDynamicSizing;
        return react.createElement(RNView, { testID: "gorhom-sheet-modal" }, children);
      },
    ),
    BottomSheetHandle: () => null,
    BottomSheetScrollView: ({ children, testID }: { children?: ReactNode; testID?: string }) => {
      layoutState.scrollWrapperMounts += 1;
      return react.createElement(
        RNView,
        { testID, "data-menu-sheet-scroll": "true" } as Record<string, unknown>,
        children,
      );
    },
    useBottomSheetGestureHandlers: () => ({
      contentPanGestureHandler: {},
      handlePanGestureHandler: {},
    }),
    useBottomSheetInternal: () => ({
      enableDynamicSizing: true,
      animatedLayoutState,
      animatedDetentsState: { get: () => ({ detents: [] }) },
      animatedKeyboardState: { get: () => ({ heightWithinContainer: 0, status: "HIDDEN" }) },
      animatedPosition: { value: 0, get: () => 0 },
    }),
  };
});

import { MenuItem, MenuRoot, MenuSubTrigger, MenuSurface, type MenuPageDefinition } from "./index";

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.spyOn(Dimensions, "get").mockReturnValue({ width: 390, height: 844, scale: 1, fontScale: 1 });
  layoutState.compact = true;
  layoutState.contentHeight = -999;
  layoutState.maxDynamicContentSize = undefined;
  layoutState.enableDynamicSizing = undefined;
  layoutState.scrollWrapperMounts = 0;
});

const TEST_SAFE_INSETS = { top: 24, right: 0, bottom: 48, left: 0 };
const TEST_SHEET_TRAILING = <Text testID="sheet-trailing">Action</Text>;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(node: ReactNode) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root?.render(
      <SafeAreaInsetsContext.Provider value={TEST_SAFE_INSETS}>
        {node}
      </SafeAreaInsetsContext.Provider>,
    ),
  );
  return container;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function SheetProbe() {
  const inSheet = useIsInsideBottomSheet();
  const insets = useSafeAreaInsets();
  return (
    <View testID="raw-body">
      <Text testID="scope-probe">{`${inSheet ? "inside" : "outside"}:${insets.bottom}`}</Text>
    </View>
  );
}

describe("MenuSheetSurface", () => {
  it("skips MenuSheetScrollView in raw-canvas mode (scrollable={false}) while keeping BottomSheetScope, BottomSafeAreaInset, and MenuSheetHeader", () => {
    const host = mount(
      <MenuRoot compactMode="sheet" defaultOpen>
        <MenuSurface
          scrollable={false}
          sheetTitle="Plugin Popover"
          sheetTrailing={TEST_SHEET_TRAILING}
          testID="plugin-sheet"
        >
          <SheetProbe />
        </MenuSurface>
      </MenuRoot>,
    );

    expect(layoutState.scrollWrapperMounts).toBe(0);
    expect(layoutState.enableDynamicSizing).toBe(true);
    expect(layoutState.maxDynamicContentSize).toBeGreaterThan(0);
    expect(host.querySelector('[data-menu-sheet-scroll="true"]')).toBeNull();
    expect(host.querySelector('[data-testid="scope-probe"]')?.textContent).toBe("inside:0");
    expect(host.textContent).toContain("Plugin Popover");
    expect(host.querySelector('[data-testid="sheet-trailing"]')?.textContent).toBe("Action");

    const sheetContent = host.querySelector('[data-testid="plugin-sheet-content"]') as HTMLElement;
    expect(sheetContent).not.toBeNull();
    expect(sheetContent.style.paddingBottom).toBe("48px");
  });

  it("switches between MenuSheetScrollView and raw-canvas mode per page when a menu opens a popover page", () => {
    const pages: MenuPageDefinition[] = [
      {
        id: "details",
        title: "Details",
        scrollable: false,
        content: <SheetProbe />,
      },
    ];
    const host = mount(
      <MenuRoot compactMode="sheet" defaultOpen>
        <MenuSurface scrollable sheetTitle="Actions" pages={pages} testID="hybrid-sheet">
          <MenuSubTrigger id="details" testID="open-details">
            Details
          </MenuSubTrigger>
        </MenuSurface>
      </MenuRoot>,
    );

    expect(layoutState.scrollWrapperMounts).toBe(1);
    const trigger = host.querySelector('[data-testid="open-details"]') as HTMLElement;
    act(() => trigger.click());

    // After navigating into the popover page (`scrollable: false`), MenuSheetScrollView unmounts
    // and raw-canvas mode renders with BottomSheetScope, BottomSafeAreaInset, and back header.
    expect(layoutState.scrollWrapperMounts).toBe(1);
    expect(host.querySelector('[data-testid="scope-probe"]')?.textContent).toBe("inside:0");
    expect(host.querySelector('[data-testid="menu-sheet-back"]')).not.toBeNull();
    const sheetContent = host.querySelector('[data-testid="hybrid-sheet-content"]') as HTMLElement;
    expect(sheetContent.style.paddingBottom).toBe("48px");
  });

  it("keeps MenuSheetScrollView for menu sheets when scrollable is omitted or true", () => {
    const host = mount(
      <MenuRoot compactMode="sheet" defaultOpen>
        <MenuSurface sheetTitle="Menu" testID="menu-sheet">
          <MenuItem testID="menu-row">Row</MenuItem>
        </MenuSurface>
      </MenuRoot>,
    );

    expect(layoutState.scrollWrapperMounts).toBe(1);
    expect(host.querySelector('[data-testid="menu-sheet-content"]')).not.toBeNull();
  });
});
