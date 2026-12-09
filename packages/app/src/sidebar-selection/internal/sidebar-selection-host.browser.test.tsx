import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, useCallback } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { Dimensions, Pressable, Text } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { SidebarToastRegion, SidebarToastStage } from "@/components/sidebar/sidebar-toast-region";
import { SidebarWorkspaceContextMenu } from "@/components/sidebar/sidebar-workspace-menu";
import { ToastProvider, useToast } from "@/contexts/toast-context";
import type { ToastApi } from "@/components/toast-host";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import { i18n } from "@/i18n/i18next";
import { dispatchTopOverlayKeyDown } from "@/keyboard";
import { ActionRegistryProvider, useActionHandler } from "@/actions";
import { createCoreRegistries, type CoreRegistries } from "@/core-actions";
import { useLongPressDragInteraction } from "@/components/sidebar/use-long-press-drag-interaction";
import {
  registerSidebarVisibleWorkspaceKeysReader,
  SidebarSelectionHost,
  useIsSidebarSelectionMode,
  useIsWorkspaceBulkSelected,
  useSidebarSelectionStore,
  useWorkspaceSelectionPress,
} from "@/sidebar-selection";
import {
  DEFAULT_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  type LeftSidebarPresentation,
} from "@/stores/panel-store";
import { ShellLayoutProvider } from "@/shell-layout/provider";
import type { ShellIntent } from "@/shell-layout/types";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { useWorkspaceRowPress } from "../../../modules/paseo-press-feedback";
import { getShortcutOs } from "@/utils/shortcut-platform";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let releaseVisibleKeys: (() => void) | null = null;

function makeEntry(id: string): SidebarWorkspaceEntry {
  return {
    workspaceKey: `srv:${id}`,
    workspaceId: id,
    serverId: "srv",
    projectViewKey: "prj-view",
    projectName: "Repo",
    projectRootPath: "/repo",
    workspaceDirectory: `/repo/${id}`,
    workspaceDirectoryLabel: id,
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: id,
    title: null,
    currentBranch: id,
    statusBucket: "done",
    statusEnteredAt: null,
    waitingOn: 0,
    heartbeatCount: 0,
    createdAt: null,
    lastUserMessageAt: null,
    archivingAt: null,
    diffStat: null,
    prHint: null,
    pinnedAt: null,
    background: false,
    labels: [],
    scripts: [],
    hasRunningScripts: false,
    archiveHasUncommittedChanges: null,
    archiveUnpushedCommitCount: null,
  };
}

let core: CoreRegistries | null = null;
let capturedSidebarToast: ToastApi | null = null;
let fallbackArchiveCount = 0;

function FallbackArchiveProbe() {
  useActionHandler("paseo/workspace.archive", () => {
    fallbackArchiveCount += 1;
  });
  return null;
}

function SidebarToastProbe() {
  capturedSidebarToast = useToast();
  return null;
}

const noop = () => {};
// Beside the row's centre, where the row-level clicks land.
const ARCHIVE_BUTTON_STYLE = { position: "absolute", right: 0, top: 0 } as const;
let navigatedKeys: string[] = [];
let archivedKeys: string[] = [];
let disabledKeys = new Set<string>();
const rowLongPressRefs = new Map<string, { current: boolean }>();

let rowRenderCount = 0;

const SelectableRowProbe = React.memo(function SelectableRowProbe({
  entry,
}: {
  entry: SidebarWorkspaceEntry;
}) {
  rowRenderCount += 1;
  const isSelectionMode = useIsSidebarSelectionMode();
  const isBulkSelected = useIsWorkspaceBulkSelected(entry.workspaceKey);
  const handleNavigate = useCallback(() => {
    navigatedKeys.push(entry.workspaceKey);
  }, [entry.workspaceKey]);
  const handleArchive = useCallback(() => {
    archivedKeys.push(entry.workspaceKey);
  }, [entry.workspaceKey]);
  // The row's gesture state, wired the way sidebar rows wire it.
  const interaction = useLongPressDragInteraction({ drag: noop, menuController: null });
  rowLongPressRefs.set(entry.workspaceKey, interaction.didLongPressRef);
  const rowPress = useWorkspaceRowPress({
    didLongPressRef: interaction.didLongPressRef,
    onPress: handleNavigate,
    selected: false,
  });
  const { onPress, onPressIn } = useWorkspaceSelectionPress({
    workspaceKey: entry.workspaceKey,
    onNavigate: rowPress.onPress,
    onNavigatePressIn: rowPress.onPressIn,
    onPressIn: interaction.handlePressIn,
  });
  return (
    <SidebarWorkspaceContextMenu
      contextMenuOpen={false}
      onContextMenuOpenChange={noop}
      workspace={entry}
      workspaceKey={entry.workspaceKey}
      enabled={!isSelectionMode}
      accessibilityRole={isSelectionMode ? "checkbox" : "button"}
      aria-checked={isSelectionMode ? isBulkSelected : undefined}
      highlightStyle={undefined}
      delayPressIn={rowPress.delayPressIn}
      disabled={disabledKeys.has(entry.workspaceKey)}
      onPress={onPress}
      onPressIn={onPressIn}
      testID={`sidebar-workspace-row-${entry.workspaceKey}`}
    >
      <Text>{entry.name}</Text>
      <Pressable
        accessibilityRole="button"
        style={ARCHIVE_BUTTON_STYLE}
        onPress={handleArchive}
        testID={`archive-${entry.workspaceKey}`}
      >
        <Text>archive</Text>
      </Pressable>
    </SidebarWorkspaceContextMenu>
  );
});

/** The sidebar's toast region and selection host around the probe rows, as the list mounts them. */
const SidebarProbe = React.memo(function SidebarProbe({
  entries,
  entriesByKey,
}: {
  entries: readonly SidebarWorkspaceEntry[];
  entriesByKey: ReadonlyMap<string, SidebarWorkspaceEntry>;
}) {
  return (
    <SidebarToastRegion active>
      <SidebarToastStage>
        <SidebarToastProbe />
        {entries.map((entry) => (
          <SelectableRowProbe key={entry.workspaceKey} entry={entry} />
        ))}
      </SidebarToastStage>
      <SidebarSelectionHost active workspaceEntriesByKey={entriesByKey} />
    </SidebarToastRegion>
  );
});

let setHostSidebarPresentation: ((presentation: LeftSidebarPresentation) => void) | null = null;

function intentForSidebarPresentation(presentation: LeftSidebarPresentation): ShellIntent {
  return {
    chromeEnabled: presentation !== "hidden",
    focusMode: false,
    leadingWantedDocked: presentation === "dock",
    leadingPreferredWidth: DEFAULT_SIDEBAR_WIDTH,
    trailingWantedOpen: false,
    trailingPreferredWidth: 320,
    trailingMinWidth: 240,
    centerMinWidth: 0,
    activeOverlay: presentation === "overlay" ? "leading" : "none",
    leadingSuspended: presentation === "suspended",
    leadingSuspendedVisible: false,
    floatingHeaderEligible: false,
    hasTopLeftWindowControls: false,
    leadingUsageItemShown: false,
  };
}

function TestShellWrapper({ children }: { children: React.ReactNode }) {
  const [presentation, setPresentation] = React.useState<LeftSidebarPresentation>("hidden");
  setHostSidebarPresentation = setPresentation;
  const intent = React.useMemo(() => intentForSidebarPresentation(presentation), [presentation]);
  return (
    <ViewportProvider>
      <ShellLayoutProvider intent={intent} reconcileOverlayStore={false}>
        {children}
      </ShellLayoutProvider>
    </ViewportProvider>
  );
}

function mountHost(
  entries: readonly SidebarWorkspaceEntry[],
  sidebarWidth = DEFAULT_SIDEBAR_WIDTH,
) {
  const entriesByKey = new Map(entries.map((entry) => [entry.workspaceKey, entry]));
  releaseVisibleKeys = registerSidebarVisibleWorkspaceKeysReader(() =>
    entries.map((entry) => entry.workspaceKey),
  );
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  // Give the sidebar room so the floating selection bar sits below the rows instead of on them.
  container.style.cssText = `display:flex;flex-direction:column;width:${sidebarWidth}px;height:640px;`;
  document.body.appendChild(container);
  root = createRoot(container);
  const registries = createCoreRegistries();
  core = registries;
  act(() => {
    root?.render(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <SafeAreaProvider>
            <TestShellWrapper>
              <ActionRegistryProvider actions={registries.actions} scopes={registries.scopes}>
                <FallbackArchiveProbe />
                <ToastProvider>
                  <SidebarProbe entries={entries} entriesByKey={entriesByKey} />
                </ToastProvider>
              </ActionRegistryProvider>
            </TestShellWrapper>
          </SafeAreaProvider>
        </I18nextProvider>
      </QueryClientProvider>,
    );
  });
}

afterEach(() => {
  core = null;
  capturedSidebarToast = null;
  setHostSidebarPresentation = null;
  fallbackArchiveCount = 0;
  rowRenderCount = 0;
  navigatedKeys = [];
  archivedKeys = [];
  disabledKeys = new Set();
  rowLongPressRefs.clear();
  act(() => {
    useSidebarSelectionStore.getState().exit();
  });
  releaseVisibleKeys?.();
  releaseVisibleKeys = null;
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function row(id: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(
    `[data-testid="sidebar-workspace-row-srv:${id}"]`,
  );
  if (!element) throw new Error(`Row ${id} is not mounted`);
  return element;
}

function rectOf(testID: string): DOMRect {
  const element = document.querySelector<HTMLElement>(`[data-testid="${testID}"]`);
  if (!element) throw new Error(`${testID} is not mounted`);
  return element.getBoundingClientRect();
}

function selectedIds(): string[] {
  const state = useSidebarSelectionStore.getState();
  if (!state.active) return [];
  return [...state.selectedKeys].map((key) => key.replace("srv:", "")).sort();
}

function markGestureCanceled(id: string) {
  const ref = rowLongPressRefs.get(`srv:${id}`);
  if (!ref) throw new Error(`Row ${id} is not mounted`);
  ref.current = true;
}

/** Holds the primary mouse button on a row past the long-press delay, then releases it. */
async function slowClick(element: HTMLElement) {
  const box = element.getBoundingClientRect();
  const init = {
    bubbles: true,
    cancelable: true,
    button: 0,
    clientX: box.left + box.width / 2,
    clientY: box.top + box.height / 2,
  };
  element.dispatchEvent(new MouseEvent("mousedown", { ...init, buttons: 1 }));
  await new Promise((resolve) => setTimeout(resolve, 700));
  element.dispatchEvent(new MouseEvent("mouseup", init));
  element.dispatchEvent(new MouseEvent("click", init));
}

// Cmd on macOS, Ctrl on Windows and Linux, matching the shortcut layer's `mod`.
const MOD_KEY = getShortcutOs() === "mac" ? "Meta" : "Control";

describe("sidebar workspace row presses", () => {
  it("navigates on Cmd/Ctrl+click and Cmd/Ctrl+Shift+click outside select mode, and toggles with Cmd/Ctrl+click once active", async () => {
    mountHost(["a", "b", "c", "d"].map(makeEntry));

    await userEvent.click(row("a"));
    expect(navigatedKeys).toEqual(["srv:a"]);
    expect(useSidebarSelectionStore.getState().active).toBe(false);

    // Cmd/Ctrl+click (and Cmd/Ctrl+Shift+click) must not enter select mode from idle.
    await userEvent.click(row("c"), { modifiers: [MOD_KEY] });
    expect(useSidebarSelectionStore.getState().active).toBe(false);
    expect(navigatedKeys).toEqual(["srv:a", "srv:c"]);

    await userEvent.click(row("d"), { modifiers: [MOD_KEY, "Shift"] });
    expect(useSidebarSelectionStore.getState().active).toBe(false);
    expect(navigatedKeys).toEqual(["srv:a", "srv:c", "srv:d"]);

    // Once select mode is entered (e.g. via Shift+click), Cmd/Ctrl+click and plain clicks toggle.
    await userEvent.click(row("c"), { modifiers: ["Shift"] });
    expect(selectedIds()).toEqual(["c"]);

    await userEvent.click(row("b"), { modifiers: [MOD_KEY] });
    await userEvent.click(row("d"), { modifiers: [MOD_KEY] });
    expect(selectedIds()).toEqual(["b", "c", "d"]);

    await userEvent.click(row("c"), { modifiers: [MOD_KEY] });
    expect(selectedIds()).toEqual(["b", "d"]);

    // Plain clicks keep toggling while select mode is on.
    await userEvent.click(row("a"));
    expect(selectedIds()).toEqual(["a", "b", "d"]);
    expect(navigatedKeys).toEqual(["srv:a", "srv:c", "srv:d"]);
  });

  it("selects on the first Shift+click or select-mode click after an earlier gesture ended as a long press", async () => {
    mountHost(["a", "b", "c"].map(makeEntry));

    // A scroll, swipe, drag, or long-press menu leaves the flag set without firing onPress.
    // Ctrl+click on Windows/Linux gets no press-in on web, so nothing clears it first.
    markGestureCanceled("a");
    await userEvent.click(row("a"), { modifiers: ["Shift"] });
    expect(selectedIds()).toEqual(["a"]);

    markGestureCanceled("b");
    await userEvent.click(row("b"), { modifiers: [MOD_KEY] });
    expect(selectedIds()).toEqual(["a", "b"]);

    markGestureCanceled("c");
    await userEvent.click(row("c"));
    expect(selectedIds()).toEqual(["a", "b", "c"]);
  });

  it("opens a row on a slow click and still selects it on the next Shift+click and Cmd/Ctrl+click", async () => {
    mountHost(["a", "b"].map(makeEntry));

    await act(() => slowClick(row("a")));
    expect(navigatedKeys).toEqual(["srv:a"]);

    await userEvent.click(row("a"), { modifiers: ["Shift"] });
    expect(selectedIds()).toEqual(["a"]);

    await userEvent.click(row("b"), { modifiers: [MOD_KEY] });
    expect(selectedIds()).toEqual(["a", "b"]);
  });

  it("enters select mode on the Shift+clicked row alone, then extends and shrinks the range", async () => {
    mountHost(["a", "b", "c", "d", "e", "f"].map(makeEntry));

    await userEvent.click(row("b"), { modifiers: ["Shift"] });
    expect(selectedIds()).toEqual(["b"]);

    await userEvent.click(row("e"), { modifiers: ["Shift"] });
    expect(selectedIds()).toEqual(["b", "c", "d", "e"]);

    await userEvent.click(row("c"), { modifiers: ["Shift"] });
    expect(selectedIds()).toEqual(["b", "c"]);

    // Cmd/Ctrl+click moves the anchor; the next Shift range grows from there and keeps b..c.
    await userEvent.click(row("f"), { modifiers: [MOD_KEY] });
    await userEvent.click(row("e"), { modifiers: ["Shift"] });
    expect(selectedIds()).toEqual(["b", "c", "e", "f"]);
    expect(navigatedKeys).toEqual([]);
  });
});

function pointerInit(element: HTMLElement, button: number) {
  const box = element.getBoundingClientRect();
  return {
    bubbles: true,
    cancelable: true,
    button,
    clientX: box.left + box.width / 2,
    clientY: box.top + box.height / 2,
  };
}

/** The two halves of a mouse click, so a test can look between them. */
function mouse(element: HTMLElement, button = 0) {
  const init = pointerInit(element, button);
  const buttons = { 0: 1, 2: 2, 1: 4 }[button] ?? 0;
  return {
    down: () => element.dispatchEvent(new MouseEvent("mousedown", { ...init, buttons })),
    up: () => {
      element.dispatchEvent(new MouseEvent("mouseup", init));
      if (button === 0) element.dispatchEvent(new MouseEvent("click", init));
    },
  };
}

function touchTap(element: HTMLElement) {
  const init = pointerInit(element, 0);
  const touch = new Touch({
    identifier: 1,
    target: element,
    clientX: init.clientX,
    clientY: init.clientY,
  });
  return {
    start: () =>
      element.dispatchEvent(
        new TouchEvent("touchstart", { ...init, touches: [touch], changedTouches: [touch] }),
      ),
    end: () => {
      element.dispatchEvent(
        new TouchEvent("touchend", { ...init, touches: [], changedTouches: [touch] }),
      );
      element.dispatchEvent(new MouseEvent("click", init));
    },
  };
}

function dockSidebar() {
  act(() => {
    setHostSidebarPresentation?.("dock");
  });
}

describe("sidebar workspace row presses on the docked sidebar", () => {
  it("opens the row on mouse-down and does not open it again on mouse-up", () => {
    mountHost(["a", "b"].map(makeEntry));
    dockSidebar();

    const press = mouse(row("b"));
    act(() => press.down());
    expect(navigatedKeys).toEqual(["srv:b"]);

    act(() => press.up());
    expect(navigatedKeys).toEqual(["srv:b"]);

    // The next press is a fresh press: it opens its own row once.
    const next = mouse(row("a"));
    act(() => next.down());
    act(() => next.up());
    expect(navigatedKeys).toEqual(["srv:b", "srv:a"]);
  });

  it("opens the row once when the mouse is released away from it", async () => {
    mountHost(["a", "b"].map(makeEntry));
    dockSidebar();

    act(() => mouse(row("a")).down());
    act(() => {
      document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
    });
    expect(navigatedKeys).toEqual(["srv:a"]);

    // A keyboard press afterwards is not swallowed by the earlier mouse press.
    act(() => row("b").focus());
    await userEvent.keyboard("{Enter}");
    expect(navigatedKeys).toEqual(["srv:a", "srv:b"]);
  });

  it("does not start selecting when Shift is held only at release", () => {
    mountHost(["a", "b"].map(makeEntry));
    dockSidebar();

    const init = pointerInit(row("a"), 0);
    act(() => mouse(row("a")).down());
    expect(navigatedKeys).toEqual(["srv:a"]);
    act(() => {
      row("a").dispatchEvent(new MouseEvent("mouseup", { ...init, shiftKey: true }));
      row("a").dispatchEvent(new MouseEvent("click", { ...init, shiftKey: true }));
    });
    expect(useSidebarSelectionStore.getState().active).toBe(false);
    expect(navigatedKeys).toEqual(["srv:a"]);
  });

  it("opens on Cmd/Ctrl+click after an earlier press ended away from its row", async () => {
    mountHost(["a", "b"].map(makeEntry));
    dockSidebar();

    act(() => mouse(row("a")).down());
    act(() => {
      document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
    });
    expect(navigatedKeys).toEqual(["srv:a"]);

    // Cmd/Ctrl+click starts no press, so nothing owes it a suppressed release.
    await userEvent.click(row("a"), { modifiers: [MOD_KEY] });
    expect(navigatedKeys).toEqual(["srv:a", "srv:a"]);
  });

  it("leaves a Cmd/Ctrl press to open on release", () => {
    // react-native-web starts a press for Cmd (macOS) but not for Ctrl, so the router is driven
    // directly to cover the platform where the modifier press does reach it.
    const calls: string[] = [];
    let router: ReturnType<typeof useWorkspaceSelectionPress> | null = null;
    function RouterProbe() {
      router = useWorkspaceSelectionPress({
        workspaceKey: "srv:a",
        onNavigate: () => calls.push("navigate"),
        onNavigatePressIn: () => {
          calls.push("navigate on press-in");
          return true;
        },
      });
      return null;
    }
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    act(() => root?.render(<RouterProbe />));

    const modFlag = MOD_KEY === "Meta" ? "metaKey" : "ctrlKey";
    const modPress = { nativeEvent: { type: "mousedown", [modFlag]: true } } as never;
    act(() => router?.onPressIn(modPress));
    act(() => router?.onPress(modPress));
    expect(calls).toEqual(["navigate"]);
  });

  it("opens the row from the keyboard on release", async () => {
    mountHost(["a", "b"].map(makeEntry));
    dockSidebar();

    act(() => row("a").focus());
    await userEvent.keyboard("{Enter}");
    expect(navigatedKeys).toEqual(["srv:a"]);
    await userEvent.keyboard(" ");
    expect(navigatedKeys).toEqual(["srv:a", "srv:a"]);
  });

  it("does not rerender docked workspace rows on unrelated viewport height resizes and switches press behavior when narrowing below 600px", async () => {
    await page.viewport(1280, 800);
    await expect.poll(() => Dimensions.get("window").width).toBe(1280);
    mountHost(["a"].map(makeEntry));
    dockSidebar();

    const rendersBeforeResize = rowRenderCount;
    await page.viewport(1280, 920);
    await expect.poll(() => Dimensions.get("window").height).toBe(920);
    expect(rowRenderCount).toBe(rendersBeforeResize);

    // Still docked after vertical resize: opens on mouse-down.
    const dockedPress = mouse(row("a"));
    act(() => dockedPress.down());
    expect(navigatedKeys).toEqual(["srv:a"]);
    act(() => dockedPress.up());
    expect(navigatedKeys).toEqual(["srv:a"]);

    // Narrowing below 600px switches leading to overlay: row waits for mouse-up.
    navigatedKeys = [];
    await page.viewport(480, 800);
    await expect.poll(() => Dimensions.get("window").width).toBe(480);
    const compactPress = mouse(row("a"));
    act(() => compactPress.down());
    expect(navigatedKeys).toEqual([]);
    act(() => compactPress.up());
    expect(navigatedKeys).toEqual(["srv:a"]);

    await page.viewport(1280, 800);
    await expect.poll(() => Dimensions.get("window").width).toBe(1280);
  });

  it("waits for mouse-up on the overlay sidebar and while the sidebar is hidden", () => {
    mountHost(["a"].map(makeEntry));
    for (const leftSidebar of ["overlay", "hidden"] as const) {
      navigatedKeys = [];
      act(() => {
        setHostSidebarPresentation?.(leftSidebar);
      });
      const press = mouse(row("a"));
      act(() => press.down());
      expect(navigatedKeys).toEqual([]);
      act(() => press.up());
      expect(navigatedKeys).toEqual(["srv:a"]);
    }
  });

  it("waits for the tap to end on a touch screen", () => {
    mountHost(["a"].map(makeEntry));
    dockSidebar();

    const tap = touchTap(row("a"));
    act(() => tap.start());
    expect(navigatedKeys).toEqual([]);
    act(() => tap.end());
    expect(navigatedKeys).toEqual(["srv:a"]);
  });

  it("does not open the row for a right-click or middle-click", () => {
    mountHost(["a"].map(makeEntry));
    dockSidebar();

    for (const button of [2, 1]) {
      const press = mouse(row("a"), button);
      act(() => press.down());
      act(() => press.up());
    }
    expect(navigatedKeys).toEqual([]);
  });

  it("does not open the row for Shift+click, which starts selecting", () => {
    mountHost(["a", "b"].map(makeEntry));
    dockSidebar();

    const init = pointerInit(row("a"), 0);
    act(() => {
      row("a").dispatchEvent(new MouseEvent("mousedown", { ...init, buttons: 1, shiftKey: true }));
    });
    expect(navigatedKeys).toEqual([]);
    act(() => {
      row("a").dispatchEvent(new MouseEvent("mouseup", { ...init, shiftKey: true }));
      row("a").dispatchEvent(new MouseEvent("click", { ...init, shiftKey: true }));
    });
    expect(navigatedKeys).toEqual([]);
    expect(selectedIds()).toEqual(["a"]);
  });

  it("selects instead of opening while select mode is active", () => {
    mountHost(["a", "b"].map(makeEntry));
    dockSidebar();
    act(() => useSidebarSelectionStore.getState().pressWorkspace("srv:a", { range: false }));
    expect(useSidebarSelectionStore.getState().active).toBe(true);

    const press = mouse(row("b"));
    act(() => press.down());
    expect(navigatedKeys).toEqual([]);
    act(() => press.up());
    expect(navigatedKeys).toEqual([]);
    expect(selectedIds()).toEqual(["a", "b"]);
  });

  it("does not open a disabled row", () => {
    disabledKeys = new Set(["srv:a"]);
    mountHost(["a"].map(makeEntry));
    dockSidebar();

    const press = mouse(row("a"));
    act(() => press.down());
    act(() => press.up());
    expect(navigatedKeys).toEqual([]);
  });

  it("does not open the row when a button inside it is pressed", () => {
    mountHost(["a"].map(makeEntry));
    dockSidebar();

    const archive = document.querySelector<HTMLElement>('[data-testid="archive-srv:a"]');
    if (!archive) throw new Error("archive button is not mounted");
    const press = mouse(archive);
    act(() => press.down());
    expect(navigatedKeys).toEqual([]);
    act(() => press.up());
    expect(navigatedKeys).toEqual([]);
    expect(archivedKeys).toEqual(["srv:a"]);
  });
});

describe("SidebarSelectionHost", () => {
  it("shows a persistent sidebar toast while selecting, updates without Shift, and exits via button or Escape", async () => {
    mountHost([makeEntry("a"), makeEntry("b"), makeEntry("c")]);
    expect(document.querySelector('[data-testid="workspace-selection-toast"]')).toBeNull();

    // Enter select mode via Shift+click on "a", then plain-click "c" without Shift.
    act(() => {
      useSidebarSelectionStore.getState().pressWorkspace("srv:a", { range: true });
    });
    expect(document.querySelector('[data-testid="workspace-selection-count"]')?.textContent).toBe(
      "1 selected",
    );

    act(() => {
      useSidebarSelectionStore.getState().pressWorkspace("srv:c", { range: false });
    });
    expect(document.querySelector('[data-testid="workspace-selection-count"]')?.textContent).toBe(
      "2 selected",
    );

    // Clicking the Exit button leaves select mode and fades the persistent toast out.
    const exitButton = document.querySelector<HTMLElement>(
      '[data-testid="workspace-selection-exit"]',
    );
    expect(exitButton).not.toBeNull();
    act(() => {
      exitButton?.click();
    });
    expect(useSidebarSelectionStore.getState().active).toBe(false);
    await expect
      .poll(() => document.querySelector('[data-testid="workspace-selection-toast"]'))
      .toBeNull();

    // Re-enter with Shift+click, then Shift+click "c" for a range of 3, and exit with Escape.
    act(() => {
      useSidebarSelectionStore.getState().pressWorkspace("srv:a", { range: true });
      useSidebarSelectionStore.getState().pressWorkspace("srv:c", { range: true });
    });
    expect(document.querySelector('[data-testid="workspace-selection-count"]')?.textContent).toBe(
      "3 selected",
    );

    let prevented = false;
    act(() => {
      const handled = dispatchTopOverlayKeyDown({
        key: "Escape",
        code: "Escape",
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        repeat: false,
        preventDefault: () => {
          prevented = true;
        },
        stopPropagation: () => {},
      });
      expect(handled).toBe(true);
    });
    expect(prevented).toBe(true);
    expect(useSidebarSelectionStore.getState().active).toBe(false);
    await expect
      .poll(() => document.querySelector('[data-testid="workspace-selection-toast"]'))
      .toBeNull();
  });

  it("consumes workspace.archive while in select mode even with zero rows selected or while archiving", () => {
    mountHost([makeEntry("a"), makeEntry("b")]);

    // Outside select mode, the global fallback receives workspace.archive.
    act(() => {
      expect(core?.actions.dispatch("paseo/workspace.archive")).toBe(true);
    });
    expect(fallbackArchiveCount).toBe(1);

    // Enter select mode then deselect the only row -> 0 selected.
    act(() => {
      useSidebarSelectionStore.getState().enter("srv:a");
      useSidebarSelectionStore.getState().pressWorkspace("srv:a", { range: false });
    });
    expect(document.querySelector('[data-testid="workspace-selection-count"]')?.textContent).toBe(
      "0 selected",
    );

    // The archive shortcut must be absorbed by select mode rather than archiving the open workspace.
    act(() => {
      expect(core?.actions.dispatch("paseo/workspace.archive")).toBe(true);
    });
    expect(fallbackArchiveCount).toBe(1);

    // Same while a worktree safety check is in progress (both archive shortcut and Escape stay owned).
    act(() => {
      useSidebarSelectionStore.getState().enter("srv:a");
      useSidebarSelectionStore.getState().setArchiving(true);
    });
    act(() => {
      expect(core?.actions.dispatch("paseo/workspace.archive")).toBe(true);
      expect(
        dispatchTopOverlayKeyDown({
          key: "Escape",
          code: "Escape",
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          repeat: false,
          preventDefault: () => {},
          stopPropagation: () => {},
        }),
      ).toBe(true);
    });
    expect(fallbackArchiveCount).toBe(1);
    expect(useSidebarSelectionStore.getState().active).toBe(true);

    // A dialog over select mode hides both select mode and the global fallback, so the archive
    // shortcut archives nothing rather than the open workspace.
    const dialog = core?.scopes.activate("paseo/dialog", { covers: true });
    act(() => {
      expect(core?.actions.dispatch("paseo/workspace.archive")).toBe(false);
    });
    dialog?.release();
    expect(fallbackArchiveCount).toBe(1);
  });

  it("keeps the selection bar visible when an Undo toast is already displayed in the sidebar", () => {
    mountHost([makeEntry("a"), makeEntry("b")]);

    let dismissUndo: (() => void) | undefined;
    act(() => {
      dismissUndo = capturedSidebarToast?.show("Workspace archived", {
        durationMs: 6000,
        testID: "workspace-archived-toast",
      });
    });
    expect(document.querySelector('[data-testid="workspace-archived-toast"]')).not.toBeNull();

    act(() => {
      useSidebarSelectionStore.getState().enter("srv:a");
    });

    // Both the Undo toast and the selection bar (count, Archive, Exit) must remain visible.
    expect(document.querySelector('[data-testid="workspace-archived-toast"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="workspace-selection-toast"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="workspace-selection-count"]')?.textContent).toBe(
      "1 selected",
    );
    expect(document.querySelector('[data-testid="workspace-selection-archive"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="workspace-selection-exit"]')).not.toBeNull();

    act(() => {
      dismissUndo?.();
    });
  });

  it("toggles focused workspace checkboxes when pressing Space in select mode", () => {
    mountHost([makeEntry("a"), makeEntry("b")]);

    act(() => {
      useSidebarSelectionStore.getState().enter("srv:a");
    });

    const rowB = document.querySelector<HTMLElement>('[data-testid="sidebar-workspace-row-srv:b"]');
    expect(rowB?.getAttribute("role")).toBe("checkbox");
    expect(rowB?.getAttribute("aria-checked")).toBe("false");

    act(() => {
      rowB?.focus();
      rowB?.dispatchEvent(
        new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }),
      );
      rowB?.dispatchEvent(
        new KeyboardEvent("keydown", { key: " ", repeat: true, bubbles: true, cancelable: true }),
      );
    });
    expect(rowB?.getAttribute("aria-checked")).toBe("true");
    expect(document.querySelector('[data-testid="workspace-selection-count"]')?.textContent).toBe(
      "2 selected",
    );

    act(() => {
      rowB?.dispatchEvent(
        new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }),
      );
    });
    expect(rowB?.getAttribute("aria-checked")).toBe("false");
    expect(document.querySelector('[data-testid="workspace-selection-count"]')?.textContent).toBe(
      "1 selected",
    );
  });
});

describe("WorkspaceSelectionToast layout", () => {
  it.each([MIN_SIDEBAR_WIDTH, DEFAULT_SIDEBAR_WIDTH])(
    "keeps the count, Archive and Exit on one line with Exit in the trailing corner (%i px sidebar)",
    (width) => {
      mountHost([makeEntry("a")], width);
      act(() => {
        useSidebarSelectionStore.getState().enter("srv:a");
      });

      const count = rectOf("workspace-selection-count");
      const archive = rectOf("workspace-selection-archive");
      const exit = rectOf("workspace-selection-exit");
      const card = document
        .querySelector('[data-testid="workspace-selection-exit"]')
        ?.closest('[data-testid="app-toast-message"]')?.parentElement;
      if (!card) throw new Error("Selection toast card is not mounted");
      const cardStyle = getComputedStyle(card);
      const cardContentRight =
        card.getBoundingClientRect().right -
        Number.parseFloat(cardStyle.borderRightWidth) -
        Number.parseFloat(cardStyle.paddingRight);

      const middle = (rect: DOMRect) => rect.top + rect.height / 2;
      expect(Math.abs(middle(count) - middle(exit))).toBeLessThan(1);
      expect(Math.abs(middle(archive) - middle(exit))).toBeLessThan(1);
      expect(count.right).toBeLessThanOrEqual(archive.left);
      expect(archive.right).toBeLessThanOrEqual(exit.left);
      expect(Math.abs(exit.right - cardContentRight)).toBeLessThan(1);
    },
  );
});
