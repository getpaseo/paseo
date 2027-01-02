/**
 * @vitest-environment jsdom
 */
import React, { act, useState, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultWorkspaceImageReadCoordinator } from "@/assistant-image/file-acquisition";
import { __setAttachmentStoreForTests } from "@/attachments/store";
import type { AttachmentStore } from "@/attachments/types";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { OverlayDismissalScope, useDismissOverlays } from "@/components/ui/overlay-dismissal";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { i18n } from "@/i18n/i18next";
import { HostRuntimeStoreProvider } from "@/runtime/host-runtime";
import { fakeHostRuntime } from "@/test/fake-host-runtime";
import { WindowLayoutProvider } from "@/window-layout";
import { SafeAreaProvider } from "react-native-safe-area-context";

/**
 * Faithful stand-in for `@gorhom/portal`: renders nothing at the call site and teleports children
 * to a sibling host outside RetainedPanelActivity and OverlayDismissalScope so missing context
 * bridges fail loudly.
 */
const portalStore = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let node: React.ReactNode = null;
  return {
    put(next: React.ReactNode) {
      node = next;
      for (const listener of listeners) listener();
    },
    read: () => node,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    reset() {
      node = null;
      listeners.clear();
    },
  };
});

const sheetControls = vi.hoisted(() => ({
  dismissCalls: 0,
  presentCalls: 0,
  reset() {
    this.dismissCalls = 0;
    this.presentCalls = 0;
  },
}));

vi.mock("@gorhom/bottom-sheet", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@gorhom/bottom-sheet")>();
  const BottomSheetModal = React.forwardRef(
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
      const [open, setOpen] = useState(false);
      React.useImperativeHandle(
        ref,
        () => ({
          present: () => {
            sheetControls.presentCalls += 1;
            setOpen(true);
            onChange?.(0);
          },
          dismiss: () => {
            sheetControls.dismissCalls += 1;
            setOpen(false);
            onChange?.(-1);
            onDismiss?.();
          },
          close: () => {
            setOpen(false);
            onChange?.(-1);
          },
        }),
        [onChange, onDismiss],
      );
      React.useEffect(() => {
        portalStore.put(open ? children : null);
      }, [children, open]);
      return null;
    },
  );
  return {
    ...actual,
    BottomSheetModal,
    BottomSheetModalProvider: ({ children }: { children?: React.ReactNode }) => children,
    BottomSheetBackdrop: () => null,
    BottomSheetScrollView: ({ children }: { children?: React.ReactNode }) =>
      React.createElement("div", { "data-testid": "bottom-sheet-scroll-view" }, children),
    useBottomSheetInternal: () => ({
      animatedAnimationState: { get: () => ({ nextIndex: undefined }) },
      animatedDetentsState: { get: () => ({ closedDetentPosition: 0 }) },
      animatedPosition: { value: 0 },
    }),
  };
});

vi.mock("expo-image", () => ({
  Image: (props: Record<string, unknown>) =>
    React.createElement("img", {
      "data-testid": props.testID,
      src:
        typeof props.source === "object" && props.source && "uri" in props.source
          ? String((props.source as { uri?: string }).uri ?? "")
          : "",
    }),
}));

import { ToolCallSheetProvider, useToolCallSheet, type ToolCallSheetData } from "./tool-call-sheet";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function PortalMirror() {
  const content = useSyncExternalStore(portalStore.subscribe, portalStore.read, portalStore.read);
  return React.createElement("div", { "data-testid": "portal-host" }, content);
}

function createValidPngBytes(width = 400, height = 300): Uint8Array {
  const png = new Uint8Array(45);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(png.buffer);
  view.setUint32(8, 13, false);
  png.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  png.set([0x49, 0x45, 0x4e, 0x44], 37);
  return png;
}

const memoryStore: AttachmentStore = {
  storageType: "web-indexeddb",
  async save(input) {
    return {
      id: input.id ?? "att_sheet",
      mimeType: input.mimeType ?? "image/png",
      storageType: "web-indexeddb",
      storageKey: input.id ?? "att_sheet",
      fileName: input.fileName,
      createdAt: 1,
    };
  },
  async encodeBase64() {
    return "";
  },
  async readBytes() {
    return new Uint8Array();
  },
  async resolvePreviewUrl() {
    return "blob:sheet-preview";
  },
  async releasePreviewUrl() {},
  async delete() {},
  async garbageCollect() {},
};

const FakeIcon = () => React.createElement("span", { "data-icon": "Eye" });

let root: Root;
let container: HTMLDivElement;
let queryClient: QueryClient;

beforeEach(async () => {
  portalStore.reset();
  sheetControls.reset();
  __setAttachmentStoreForTests(memoryStore);
  await i18n.changeLanguage("en");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  act(() => root.unmount());
  portalStore.reset();
  queryClient.clear();
  defaultWorkspaceImageReadCoordinator.clear();
  __setAttachmentStoreForTests(null);
  container.remove();
});

describe("ToolCallSheet portal wiring and overlay coordination", () => {
  it("acquires images across the portal via HostRuntimeStore, dismisses lightbox before sheet, and closes on inactive panel", async () => {
    const pngBytes = createValidPngBytes(400, 300);
    const reads: Array<{ cwd: string; path: string }> = [];
    const client = {
      async readFileConditional(cwd: string, path: string) {
        reads.push({ cwd, path });
        return {
          status: "modified" as const,
          kind: "image" as const,
          path,
          mime: "image/png",
          size: pngBytes.byteLength,
          modifiedAt: "2026-12-20T00:00:00.000Z",
          revision: "rev-1",
          bytes: pngBytes,
        };
      },
    };
    const runtime = fakeHostRuntime({ srv_portal: { client } });

    let triggerOpen: ((data: ToolCallSheetData) => void) | null = null;
    let triggerDismissAll: (() => Promise<void>) | null = null;
    let setPanelActive: ((active: boolean) => void) | null = null;

    function Controls() {
      const { openToolCall } = useToolCallSheet();
      const dismissOverlays = useDismissOverlays();
      triggerOpen = openToolCall;
      triggerDismissAll = dismissOverlays;
      return null;
    }

    function SheetScope({ active }: { active: boolean }) {
      return (
        <OverlayDismissalScope>
          <RetainedPanelActivity active={active}>
            <ToolCallSheetProvider>
              <Controls />
            </ToolCallSheetProvider>
          </RetainedPanelActivity>
        </OverlayDismissalScope>
      );
    }

    function Harness() {
      const [active, setActive] = useState(true);
      setPanelActive = setActive;
      return (
        <QueryClientProvider client={queryClient}>
          <HostRuntimeStoreProvider store={runtime}>
            <CoreRegistriesProvider>
              <SafeAreaProvider>
                <WindowLayoutProvider>
                  <SheetScope active={active} />
                  <PortalMirror />
                </WindowLayoutProvider>
              </SafeAreaProvider>
            </CoreRegistriesProvider>
          </HostRuntimeStoreProvider>
        </QueryClientProvider>
      );
    }

    await act(async () => {
      root.render(<Harness />);
    });

    await act(async () => {
      triggerOpen?.({
        toolName: "read_file",
        displayName: "Read",
        detail: { type: "read", filePath: "shots/portal.png" },
        status: "completed",
        serverId: "srv_portal",
        cwd: "/repo",
        occurrenceKey: "agent-1:sheet-call",
        itemTimestampMs: 5000,
        icon: FakeIcon,
      });
    });

    // HostRuntimeStore lookup succeeds across the portal boundary.
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="tool-call-image-trigger-0"]')).not.toBeNull();
    });
    expect(reads).toEqual([{ cwd: "/repo", path: "shots/portal.png" }]);

    // Clicking the preview opens AttachmentLightbox inside the portal.
    const trigger = document.querySelector(
      '[data-testid="tool-call-image-trigger-0"]',
    ) as HTMLElement;
    await act(async () => {
      trigger.click();
    });
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="attachment-lightbox-backdrop"]')).not.toBeNull();
    });

    // First dismissOverlays() closes ONLY AttachmentLightbox and returns to ToolCallSheet.
    let dismissPromise: Promise<void> | undefined;
    act(() => {
      dismissPromise = triggerDismissAll?.();
    });
    await dismissPromise;
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="attachment-lightbox-backdrop"]')).toBeNull();
    });
    expect(document.querySelector('[data-testid="tool-call-sheet-close"]')).not.toBeNull();
    expect(sheetControls.dismissCalls).toBe(0);

    // Re-open lightbox and verify Escape closes ONLY AttachmentLightbox first, keeping ToolCallSheet open.
    const reopenForEscape = document.querySelector(
      '[data-testid="tool-call-image-trigger-0"]',
    ) as HTMLElement;
    await act(async () => {
      reopenForEscape.click();
    });
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="attachment-lightbox-backdrop"]')).not.toBeNull();
    });
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="attachment-lightbox-backdrop"]')).toBeNull();
    });
    expect(document.querySelector('[data-testid="tool-call-sheet-close"]')).not.toBeNull();
    expect(sheetControls.dismissCalls).toBe(0);

    // Re-open lightbox and switch RetainedPanelActivity to inactive -> closes both lightbox and sheet.
    const reopenTrigger = document.querySelector(
      '[data-testid="tool-call-image-trigger-0"]',
    ) as HTMLElement;
    await act(async () => {
      reopenTrigger.click();
    });
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="attachment-lightbox-backdrop"]')).not.toBeNull();
    });

    await act(async () => {
      setPanelActive?.(false);
    });
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="attachment-lightbox-backdrop"]')).toBeNull();
      expect(document.querySelector('[data-testid="tool-call-sheet-close"]')).toBeNull();
    });
    expect(sheetControls.dismissCalls).toBe(1);
  });
});
