import React, { act, useCallback, useMemo, useState, type ReactNode } from "react";
import { BottomSheetModalProvider } from "@gorhom/bottom-sheet";
import { PortalHost, PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Dimensions, Pressable, Text, View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";

vi.mock("@gorhom/bottom-sheet", async () => {
  const { createGorhomSheetPassthrough } =
    await import("@/components/ui/isolated-bottom-sheet-modal/testing/gorhom-passthrough");
  return createGorhomSheetPassthrough(420);
});

import { usePaseo, type PluginPaseoApi } from "@getpaseo/plugin/client";
import {
  PaseoApiProvider,
  PluginRpcProvider,
  PluginTranslationProvider,
  PluginTranslationRuntime,
  type PluginSubscribe,
} from "@getpaseo/plugin/client/host";
import type { MenuEntry } from "@getpaseo/plugin/client/ui";
import type { ToastApi } from "@/components/toast-host";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { i18n } from "@/i18n/i18next";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { ContextMenu, DropdownMenu } from "./index";

beforeEach(() => vi.stubGlobal("React", React));

const WIDE_SAFE_AREA = {
  frame: { x: 0, y: 0, width: 1280, height: 800 },
  insets: { top: 0, right: 0, bottom: 0, left: 0 },
};

const COMPACT_SAFE_AREA = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 0, right: 0, bottom: 0, left: 0 },
};

const ROW_CLOSED_STYLE = { width: 200, height: 32 } as const;
const CTX_ROW_STYLE = { position: "absolute", left: 40, top: 80, width: 240, height: 36 } as const;
const COMBO_ROW_STYLE = {
  position: "absolute",
  left: 20,
  top: 120,
  width: 260,
  height: 36,
  flexDirection: "row",
  alignItems: "center",
} as const;
const FLEX_1 = { flex: 1 } as const;
const KEBAB_STYLE = { width: 28, height: 28 } as const;
const SMALL_BTN_STYLE = { width: 100, height: 32 } as const;
const COMPACT_BTN_STYLE = { width: 120, height: 36 } as const;

const translations = new PluginTranslationRuntime({
  getLocale: () => "en",
  subscribe: () => () => undefined,
});
const rejectRpc = () => Promise.reject(new Error("unused rpc"));
const noSubscribe: PluginSubscribe = () =>
  Object.assign(() => undefined, { ready: Promise.resolve(), release: () => Promise.resolve() });

const EMPTY_ITEMS = (): readonly MenuEntry[] => [];

function makeCountingStyle(onCall: () => void) {
  return () => {
    onCall();
    return ROW_CLOSED_STYLE;
  };
}

function staticBuilder(entries: readonly MenuEntry[]): () => readonly MenuEntry[] {
  return () => entries;
}

interface Mounted {
  root: Root;
  container: HTMLDivElement;
  queryClient: QueryClient;
}

const mounted: Mounted[] = [];

function createTestToast(): ToastApi & {
  show: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
} {
  return {
    show: vi.fn(),
    error: vi.fn(),
    dismiss: vi.fn(),
  } as unknown as ToastApi & {
    show: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
  };
}

function createFakePaseo(tag = "paseo-ctx-ok"): PluginPaseoApi {
  return { __tag: tag } as unknown as PluginPaseoApi;
}

function BrowserShellProviders({ compact, children }: { compact: boolean; children: ReactNode }) {
  return (
    <I18nextProvider i18n={i18n}>
      <SafeAreaProvider initialMetrics={compact ? COMPACT_SAFE_AREA : WIDE_SAFE_AREA}>
        <ViewportProvider>
          <CoreRegistriesProvider>
            <PortalProvider>
              <BottomSheetModalProvider>
                <RetainedPanelActivity active>{children}</RetainedPanelActivity>
                <PortalHost name="bottom-sheet" />
              </BottomSheetModalProvider>
            </PortalProvider>
          </CoreRegistriesProvider>
        </ViewportProvider>
      </SafeAreaProvider>
    </I18nextProvider>
  );
}

function PluginRuntimeTestProviders({
  queryClient,
  toast,
  paseo,
  children,
}: {
  queryClient: QueryClient;
  toast: ToastApi;
  paseo: PluginPaseoApi;
  children: ReactNode;
}) {
  return (
    <QueryClientProvider client={queryClient}>
      <ToastApiProvider api={toast}>
        <PaseoApiProvider paseo={paseo}>
          <PluginRpcProvider invoke={rejectRpc} subscribe={noSubscribe}>
            <PluginTranslationProvider runtime={translations}>{children}</PluginTranslationProvider>
          </PluginRpcProvider>
        </PaseoApiProvider>
      </ToastApiProvider>
    </QueryClientProvider>
  );
}

function mountPluginUi(
  node: ReactNode,
  options: {
    compact?: boolean;
    toast?: ToastApi;
    paseo?: PluginPaseoApi;
  } = {},
) {
  const compact = options.compact ?? false;
  const toast = options.toast ?? createTestToast();
  const paseo = options.paseo ?? createFakePaseo();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  container.style.cssText = compact
    ? "width:390px;height:844px;display:flex;flex-direction:column;position:relative;"
    : "width:1280px;height:800px;display:flex;flex-direction:column;position:relative;";
  document.body.appendChild(container);
  const root = createRoot(container);

  const renderTree = (child: ReactNode) => (
    <BrowserShellProviders compact={compact}>
      <PluginRuntimeTestProviders queryClient={queryClient} toast={toast} paseo={paseo}>
        {child}
      </PluginRuntimeTestProviders>
    </BrowserShellProviders>
  );

  act(() => root.render(renderTree(node)));
  mounted.push({ root, container, queryClient });
  return {
    container,
    toast,
    paseo,
    rerender(next: ReactNode) {
      act(() => root.render(renderTree(next)));
    },
  };
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for condition");
}

function isVisibleElement(el: HTMLElement): boolean {
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
    return false;
  }
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function findVisibleText(text: string): HTMLElement | null {
  const elements = Array.from(document.querySelectorAll("*"));
  for (const el of elements) {
    if (!(el instanceof HTMLElement)) continue;
    if (el.childElementCount === 0 && el.textContent?.trim() === text && isVisibleElement(el)) {
      return el;
    }
  }
  return null;
}

function findVisibleMenuItem(label: string): HTMLElement | null {
  const items = Array.from(document.querySelectorAll('[role="menuitem"], [role="checkbox"]'));
  for (const el of items) {
    if (!(el instanceof HTMLElement)) continue;
    if (el.textContent?.trim() === label && isVisibleElement(el)) {
      return el;
    }
  }
  return null;
}

function findSurface(): HTMLElement | null {
  const el = document.querySelector('[data-menu-surface="true"]');
  return el instanceof HTMLElement ? el : null;
}

afterEach(async () => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
    entry.queryClient.clear();
  }
  if (window.innerWidth !== 1280 || window.innerHeight !== 800) {
    await page.viewport(1280, 800);
  }
});

describe("plugin ContextMenu and DropdownMenu runtime", () => {
  it("never calls items() while closed and skips cloned DropdownMenu trigger rerenders on fresh inline closures", async () => {
    await page.viewport(1280, 800);
    const itemsBuilder = vi.fn<() => readonly MenuEntry[]>(() => [
      { kind: "item", id: "pin", title: "Pin", onPress: vi.fn() },
    ]);
    let dropdownStyleCalls = 0;

    const dropdownStyle = makeCountingStyle(() => {
      dropdownStyleCalls += 1;
    });

    let bump!: () => void;
    function Harness() {
      const [tick, setTick] = useState(0);
      bump = () => setTick((n) => n + 1);
      // Keep the Pressable element itself stable so cloning inside DropdownMenuTriggerSlot
      // re-evaluates `dropdownStyle` if and only if DropdownMenuTriggerSlot rerenders.
      const stableDropdownChild = useMemo(
        () => (
          <Pressable testID="closed-drop" style={dropdownStyle}>
            <Text>Open</Text>
          </Pressable>
        ),
        [],
      );
      const stableContextChild = useMemo(
        () => (
          <View testID="closed-row" style={ROW_CLOSED_STYLE}>
            <Text>Closed row</Text>
          </View>
        ),
        [],
      );
      return (
        <View>
          <Text testID="tick">{tick}</Text>
          {/* oxlint-disable-next-line react-perf/jsx-no-new-function-as-prop -- Deliberately passes fresh inline closures to verify zero closed-state churn. */}
          <ContextMenu items={() => itemsBuilder()}>{stableContextChild}</ContextMenu>
          {/* oxlint-disable-next-line react-perf/jsx-no-new-function-as-prop -- Deliberately passes fresh inline closures to verify zero closed-state churn. */}
          <DropdownMenu items={() => itemsBuilder()}>{stableDropdownChild}</DropdownMenu>
        </View>
      );
    }

    mountPluginUi(<Harness />);
    expect(itemsBuilder).toHaveBeenCalledTimes(0);
    const initialDropdownStyleCalls = dropdownStyleCalls;

    for (let i = 0; i < 5; i += 1) {
      act(() => bump());
    }

    expect(itemsBuilder).toHaveBeenCalledTimes(0);
    expect(dropdownStyleCalls).toBe(initialDropdownStyleCalls);
  });

  it("opens ContextMenu anchored at right-click coordinates (including pageX/pageY without clientX) and closes on Escape", async () => {
    await page.viewport(1280, 800);
    const onPin = vi.fn();
    const getItems = staticBuilder([
      { kind: "label", id: "hdr", title: "Actions" },
      {
        kind: "item",
        id: "pin",
        title: "Pin workspace",
        icon: "Pin",
        checked: true,
        onPress: onPin,
      },
      { kind: "separator", id: "sep" },
      { kind: "item", id: "hidden", title: "Hidden item", visible: false, onPress: vi.fn() },
      { kind: "item", id: "disabled", title: "Locked item", disabled: true, onPress: vi.fn() },
      { kind: "item", id: "archive", title: "Archive", tone: "danger", onPress: vi.fn() },
    ]);

    mountPluginUi(
      <ContextMenu title="Workspace alpha" items={getItems}>
        <View testID="ctx-row" style={CTX_ROW_STYLE}>
          <Text>Workspace alpha</Text>
        </View>
      </ContextMenu>,
    );

    const row = document.querySelector('[data-testid="ctx-row"]') as HTMLElement;
    expect(row).toBeTruthy();

    // Simulate GPUI-style right-click event where pageX/pageY are set and clientX/clientY are absent.
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "pageX", { value: 180 });
    Object.defineProperty(event, "pageY", { value: 100 });
    Object.defineProperty(event, "clientX", { value: undefined });
    Object.defineProperty(event, "clientY", { value: undefined });
    act(() => {
      row.dispatchEvent(event);
    });

    await waitForCondition(() => {
      const surface = findSurface();
      if (!surface) return false;
      const rect = surface.getBoundingClientRect();
      return rect.left > 0 && rect.top > 0;
    });

    const surface = findSurface()!;
    const rect = surface.getBoundingClientRect();
    // Anchored near (180, 100), never centered in the 1280x800 viewport.
    expect(Math.abs(rect.left - 180)).toBeLessThan(40);
    expect(Math.abs(rect.top - 100)).toBeLessThan(40);
    expect(findVisibleText("Actions")).not.toBeNull();
    const pinItem = findVisibleMenuItem("Pin workspace");
    expect(pinItem).not.toBeNull();
    expect(pinItem?.getAttribute("role")).toBe("checkbox");
    expect(pinItem?.getAttribute("aria-checked")).toBe("true");
    expect(findVisibleMenuItem("Hidden item")).toBeNull();
    expect(findVisibleMenuItem("Locked item")).not.toBeNull();
    expect(findVisibleMenuItem("Archive")).not.toBeNull();

    // Escape dismisses the menu.
    await userEvent.keyboard("{Escape}");
    await waitForCondition(() => findSurface() === null);
  });

  it("opens DropdownMenu anchored to trigger box and supports ContextMenu + trailing DropdownMenu without collision", async () => {
    await page.viewport(1280, 800);
    const onRowOpen = vi.fn();
    const onContextAction = vi.fn();
    const onDropdownAction = vi.fn();
    const getContextItems = staticBuilder([
      { kind: "item", id: "ctx", title: "Context action", onPress: onContextAction },
    ]);
    const getDropdownItems = staticBuilder([
      { kind: "item", id: "drop", title: "Dropdown action", onPress: onDropdownAction },
    ]);

    mountPluginUi(
      <ContextMenu title="Row menu" items={getContextItems}>
        <View testID="combo-row" style={COMBO_ROW_STYLE}>
          <Pressable testID="row-open" onPress={onRowOpen} style={FLEX_1}>
            <Text>Workspace row</Text>
          </Pressable>
          <DropdownMenu title="Row menu" items={getDropdownItems}>
            <Pressable
              testID="row-kebab"
              accessibilityRole="button"
              accessibilityLabel="More actions"
              style={KEBAB_STYLE}
            >
              <Text>...</Text>
            </Pressable>
          </DropdownMenu>
        </View>
      </ContextMenu>,
    );

    const kebab = document.querySelector('[data-testid="row-kebab"]') as HTMLElement;
    // Plugin-authored Pressable must be cloned directly without a nested outer button wrapper.
    expect(kebab.parentElement?.closest('[role="button"], button')).toBeNull();
    const kebabRect = kebab.getBoundingClientRect();

    // Left-clicking the trailing DropdownMenu opens DropdownMenu anchored near the button without triggering row press.
    await userEvent.click(kebab);
    await waitForCondition(() => {
      const surface = findSurface();
      return Boolean(surface && surface.getBoundingClientRect().top > 0);
    });

    expect(onRowOpen).not.toHaveBeenCalled();
    expect(findVisibleMenuItem("Dropdown action")).not.toBeNull();
    expect(findVisibleMenuItem("Context action")).toBeNull();

    const dropRect = findSurface()!.getBoundingClientRect();
    // Anchored tightly to the 28px trailing kebab button, not the 260px row.
    expect(Math.abs(dropRect.top - kebabRect.bottom)).toBeLessThan(12);
    expect(Math.abs(dropRect.left - kebabRect.left)).toBeLessThan(12);

    await userEvent.click(findVisibleMenuItem("Dropdown action")!);
    expect(onDropdownAction).toHaveBeenCalledTimes(1);
    await waitForCondition(() => findSurface() === null);

    // Right-clicking the row opens the ContextMenu at cursor coordinates.
    const row = document.querySelector('[data-testid="combo-row"]') as HTMLElement;
    act(() => {
      row.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 90,
          clientY: 135,
        }),
      );
    });
    await waitForCondition(() => findVisibleMenuItem("Context action") !== null);
    expect(findVisibleMenuItem("Dropdown action")).toBeNull();
  });

  it("keeps submenu navigation open across parent re-renders and invokes the latest onPress handler", async () => {
    await page.viewport(1280, 800);
    const seen: number[] = [];
    let bump!: () => void;

    function Harness() {
      const [version, setVersion] = useState(1);
      bump = () => setVersion((v) => v + 1);
      return (
        <DropdownMenu
          // oxlint-disable-next-line react-perf/jsx-no-new-function-as-prop -- Deliberately passes a fresh inline closure per render to verify open submenu stability and latest handler dispatch.
          items={() => [
            {
              kind: "menu",
              id: "move",
              title: "Move to",
              items: [
                {
                  kind: "item",
                  id: "inbox",
                  title: "Inbox",
                  onPress: () => {
                    seen.push(version);
                  },
                },
              ],
            },
          ]}
        >
          <Pressable testID="sub-trigger" style={SMALL_BTN_STYLE}>
            <Text>Open</Text>
          </Pressable>
        </DropdownMenu>
      );
    }

    mountPluginUi(<Harness />);
    await userEvent.click(document.querySelector('[data-testid="sub-trigger"]') as HTMLElement);
    await waitForCondition(() => findVisibleMenuItem("Move to") !== null);

    // Open submenu.
    await userEvent.click(findVisibleMenuItem("Move to")!);
    await waitForCondition(() => findVisibleMenuItem("Inbox") !== null);

    // Re-render parent multiple times while submenu is open with brand-new inline closures.
    act(() => bump());
    act(() => bump());

    // Submenu must stay open and pressing Inbox must invoke version 3.
    expect(findVisibleMenuItem("Inbox")).not.toBeNull();
    await userEvent.click(findVisibleMenuItem("Inbox")!);
    expect(seen).toEqual([3]);
  });

  it("closes an already-open submenu when a background update disables it", async () => {
    await page.viewport(1280, 800);
    let disableSubmenu!: () => void;

    function Harness() {
      const [subDisabled, setSubDisabled] = useState(false);
      disableSubmenu = () => setSubDisabled(true);
      return (
        <DropdownMenu
          // oxlint-disable-next-line react-perf/jsx-no-new-function-as-prop -- Rebuilds entries dynamically while open.
          items={() => [
            {
              kind: "menu",
              id: "labels",
              title: "Labels",
              disabled: subDisabled,
              items: [{ kind: "item", id: "inbox", title: "Inbox", onPress: vi.fn() }],
            },
          ]}
        >
          <Pressable testID="disable-sub-trigger" style={SMALL_BTN_STYLE}>
            <Text>Open</Text>
          </Pressable>
        </DropdownMenu>
      );
    }

    mountPluginUi(<Harness />);
    await userEvent.click(
      document.querySelector('[data-testid="disable-sub-trigger"]') as HTMLElement,
    );
    await waitForCondition(() => findVisibleMenuItem("Labels") !== null);

    await userEvent.click(findVisibleMenuItem("Labels")!);
    await waitForCondition(() => findVisibleMenuItem("Inbox") !== null);

    // Disabling the submenu while open must prune its flyout immediately.
    act(() => disableSubmenu());
    await waitForCondition(() => findVisibleMenuItem("Inbox") === null);
    expect(findVisibleMenuItem("Labels")).not.toBeNull();
  });

  it("preserves DOM node identity and focus when an open item gains a checked state", async () => {
    await page.viewport(1280, 800);
    let setChecked!: () => void;

    function Harness() {
      const [checked, updateChecked] = useState<boolean | undefined>(undefined);
      setChecked = () => updateChecked(true);
      return (
        <DropdownMenu
          // oxlint-disable-next-line react-perf/jsx-no-new-function-as-prop -- Rebuilds entries dynamically while open.
          items={() => [{ kind: "item", id: "pin", title: "Pin", checked, onPress: vi.fn() }]}
        >
          <Pressable testID="check-transition-trigger" style={SMALL_BTN_STYLE}>
            <Text>Open</Text>
          </Pressable>
        </DropdownMenu>
      );
    }

    mountPluginUi(<Harness />);
    await userEvent.click(
      document.querySelector('[data-testid="check-transition-trigger"]') as HTMLElement,
    );
    await waitForCondition(() => findVisibleMenuItem("Pin") !== null);

    const beforeNode = findVisibleMenuItem("Pin")!;
    expect(beforeNode.getAttribute("role")).toBe("menuitem");
    beforeNode.focus();

    act(() => setChecked());
    const afterNode = findVisibleMenuItem("Pin")!;
    expect(afterNode).toBe(beforeNode);
    expect(afterNode.getAttribute("role")).toBe("checkbox");
    expect(afterNode.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(beforeNode);
  });

  it("does not open an empty shell when items() returns [] or only hidden entries", async () => {
    await page.viewport(1280, 800);
    const hiddenOnlyItems = staticBuilder([
      { kind: "item", id: "only-hidden", title: "Hidden", visible: false, onPress: vi.fn() },
      { kind: "separator", id: "only-sep" },
    ]);

    mountPluginUi(
      <View>
        <ContextMenu items={EMPTY_ITEMS}>
          <View testID="empty-ctx" style={SMALL_BTN_STYLE}>
            <Text>Empty ctx</Text>
          </View>
        </ContextMenu>
        <DropdownMenu items={hiddenOnlyItems}>
          <Pressable testID="empty-drop" style={SMALL_BTN_STYLE}>
            <Text>Empty drop</Text>
          </Pressable>
        </DropdownMenu>
      </View>,
    );

    const ctxEl = document.querySelector('[data-testid="empty-ctx"]') as HTMLElement;
    const emptyCtxEvent = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 50,
      clientY: 50,
    });
    act(() => {
      ctxEl.dispatchEvent(emptyCtxEvent);
    });
    expect(findSurface()).toBeNull();
    // An empty menu must not block the browser's native context menu.
    expect(emptyCtxEvent.defaultPrevented).toBe(false);

    await userEvent.click(document.querySelector('[data-testid="empty-drop"]') as HTMLElement);
    expect(findSurface()).toBeNull();
  });

  it("catches async onPress rejections and reports them through toast without crashing", async () => {
    await page.viewport(1280, 800);
    const toast = createTestToast();
    const failingItems = staticBuilder([
      {
        kind: "item",
        id: "boom",
        title: "Fail async",
        onPress: async () => {
          throw new Error("boom from plugin");
        },
      },
    ]);

    mountPluginUi(
      <DropdownMenu items={failingItems}>
        <Pressable testID="err-trigger" style={SMALL_BTN_STYLE}>
          <Text>Open</Text>
        </Pressable>
      </DropdownMenu>,
      { toast },
    );

    await userEvent.click(document.querySelector('[data-testid="err-trigger"]') as HTMLElement);
    await waitForCondition(() => findVisibleMenuItem("Fail async") !== null);
    await userEvent.click(findVisibleMenuItem("Fail async")!);

    await waitForCondition(() => toast.error.mock.calls.length === 1);
    expect(toast.error).toHaveBeenCalledWith("boom from plugin");
  });

  it("opens as a compact bottom sheet with title header and preserves plugin context inside the sheet portal", async () => {
    await page.viewport(390, 844);
    await expect.poll(() => Dimensions.get("window").width).toBe(390);
    const toast = createTestToast();
    const paseo = createFakePaseo("compact-portal-paseo");
    const observedTags: string[] = [];

    function ContextAwareIcon() {
      const api = usePaseo() as unknown as { __tag?: string };
      if (api.__tag) observedTags.push(api.__tag);
      return <View testID="custom-ctx-icon" />;
    }

    function CompactRow() {
      const api = usePaseo() as unknown as { __tag?: string };
      const getDropdownItems = useCallback(
        (): readonly MenuEntry[] => [
          {
            kind: "item",
            id: "ping",
            title: "Ping host",
            icon: ContextAwareIcon,
            onPress: () => {
              toast.show(`ok:${api.__tag ?? "missing"}`);
            },
          },
        ],
        [api],
      );
      const getContextItems = useCallback(
        (): readonly MenuEntry[] => [
          {
            kind: "item",
            id: "ctx-ping",
            title: "Context action",
            onPress: () => {
              toast.show("ctx-ok");
            },
          },
        ],
        [],
      );
      return (
        <View>
          <DropdownMenu title="Compact workspace" items={getDropdownItems}>
            <Pressable testID="compact-trigger" style={COMPACT_BTN_STYLE}>
              <Text>Open sheet</Text>
            </Pressable>
          </DropdownMenu>
          <ContextMenu title="Compact context sheet" items={getContextItems}>
            <View testID="compact-ctx-trigger" style={COMPACT_BTN_STYLE}>
              <Text>Context target</Text>
            </View>
          </ContextMenu>
        </View>
      );
    }

    mountPluginUi(<CompactRow />, { compact: true, toast, paseo });

    await userEvent.click(document.querySelector('[data-testid="compact-trigger"]') as HTMLElement);
    await waitForCondition(() => findVisibleText("Compact workspace") !== null);
    expect(findVisibleMenuItem("Ping host")).not.toBeNull();
    expect(observedTags).toContain("compact-portal-paseo");

    await userEvent.click(findVisibleMenuItem("Ping host")!);
    expect(toast.show).toHaveBeenCalledWith("ok:compact-portal-paseo");

    const ctxTarget = document.querySelector('[data-testid="compact-ctx-trigger"]') as HTMLElement;
    act(() => {
      ctxTarget.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 60,
          clientY: 60,
        }),
      );
    });
    await waitForCondition(() => findVisibleText("Compact context sheet") !== null);
    expect(findVisibleMenuItem("Context action")).not.toBeNull();
  });

  it("keeps updated rows visible during compact sheet dismissal instead of flashing initial entries", async () => {
    await page.viewport(390, 844);
    await expect.poll(() => Dimensions.get("window").width).toBe(390);
    let renameItem!: () => void;

    function Harness() {
      const [label, setLabel] = useState("Initial action");
      renameItem = () => setLabel("Renamed action");
      return (
        <DropdownMenu
          title="Live sheet"
          // oxlint-disable-next-line react-perf/jsx-no-new-function-as-prop -- Rebuilds title dynamically while open.
          items={() => [{ kind: "item", id: "live", title: label, onPress: vi.fn() }]}
        >
          <Pressable testID="live-sheet-trigger" style={COMPACT_BTN_STYLE}>
            <Text>Open</Text>
          </Pressable>
        </DropdownMenu>
      );
    }

    mountPluginUi(<Harness />, { compact: true });
    await userEvent.click(
      document.querySelector('[data-testid="live-sheet-trigger"]') as HTMLElement,
    );
    await waitForCondition(() => findVisibleMenuItem("Initial action") !== null);

    act(() => renameItem());
    await waitForCondition(() => findVisibleMenuItem("Renamed action") !== null);

    // Selecting closes the sheet; while closing (before onDismiss fires), the renamed row stays
    // rendered rather than snapping back to "Initial action".
    await userEvent.click(findVisibleMenuItem("Renamed action")!);
    expect(findVisibleMenuItem("Renamed action")).not.toBeNull();
    expect(findVisibleMenuItem("Initial action")).toBeNull();
  });
});
