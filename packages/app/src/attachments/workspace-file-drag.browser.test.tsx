import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Dimensions, Pressable, StyleSheet as RNStyleSheet, Text, View } from "react-native";
import { PortalHost, PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { FileDropZone } from "@/components/file-drop/file-drop-zone";
import type { DroppedItem } from "@/components/file-drop/types";
import { useFileDrop } from "@/components/file-drop/use-file-drop";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu";
import { CoreActionsProvider } from "@/core-actions";
import { DragProvider } from "@/dnd";
import {
  dragElementTo,
  elementCenter,
  firePointer,
  holdTouch,
  startPointerDrag,
} from "@/dnd/testing";
import { PointerCapabilitiesProvider } from "@/hooks/pointer-capabilities";
import { i18n } from "@/i18n/i18next";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { TOUCH_POINTER_SOURCE } from "@/test/toolbar-chrome";
import type { WorkspaceFileComposerAttachment, WorkspaceFileSelection } from "./types";
import {
  useWorkspaceFileDrop,
  WorkspaceFileDraggable,
  WorkspaceFileDropZone,
} from "./workspace-file-dnd";

vi.stubGlobal("React", React);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const LINE_RANGE_SELECTION: WorkspaceFileSelection = {
  kind: "line_range",
  startLine: 10,
  endLine: 20,
};

const layoutStyles = RNStyleSheet.create({
  stage: { position: "relative", width: 700, height: 420 },
  source: { position: "absolute", left: 24, top: 24, width: 180, height: 36 },
  rows: { position: "absolute", left: 24, top: 24, width: 180 },
  row: { height: 36 },
  target: { position: "absolute", left: 260, top: 24, width: 320, height: 260 },
  fill: { flex: 1 },
});

const workspaceDrops: WorkspaceFileComposerAttachment[] = [];
const osDrops: DroppedItem[][] = [];
const rowPresses: string[] = [];

const recordRowPress = () => void rowPresses.push("row");
const recordCompactPress = () => void rowPresses.push("compact-row");
const recordWorkspaceDrop = (attachment: WorkspaceFileComposerAttachment) =>
  void workspaceDrops.push(attachment);
const recordOsDrop = (items: DroppedItem[]) => void osDrops.push(items);

let host: HTMLDivElement | null = null;
let root: Root | null = null;

async function setTestViewport(width: number, height: number): Promise<void> {
  await page.viewport(width, height);
  await expect.poll(() => Dimensions.get("window").width).toBe(width);
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  workspaceDrops.length = 0;
  osDrops.length = 0;
  rowPresses.length = 0;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
  }
  host?.remove();
  root = null;
  host = null;
});

function byTestId(id: string): HTMLElement {
  const el = document.querySelector(`[data-testid="${id}"]`);
  if (!(el instanceof HTMLElement)) {
    throw new Error(`Missing element with data-testid="${id}"`);
  }
  return el;
}

function Providers({ children }: { children: ReactNode }) {
  return (
    <I18nextProvider i18n={i18n}>
      <ViewportProvider>
        <PortalProvider shouldAddRootHost={false}>
          <DragProvider>
            {children}
            <PortalHost name="root" />
          </DragProvider>
        </PortalProvider>
      </ViewportProvider>
    </I18nextProvider>
  );
}

function DropConsumer({
  serverId,
  workspaceId,
  disabled = false,
  onWorkspaceDrop,
  onOsDrop,
}: {
  serverId: string;
  workspaceId: string | null;
  disabled?: boolean;
  onWorkspaceDrop: (attachment: WorkspaceFileComposerAttachment) => void;
  onOsDrop?: (items: DroppedItem[]) => void;
}) {
  useWorkspaceFileDrop({ serverId, workspaceId, onDrop: onWorkspaceDrop, disabled });
  useFileDrop({ onGenericFiles: onOsDrop }, { disabled });
  return (
    <View style={layoutStyles.fill} testID="composer-body">
      <Text>Composer</Text>
    </View>
  );
}

function GuardedHarness({
  targetWorkspaceId,
  sinkDisabled,
}: {
  targetWorkspaceId: string;
  sinkDisabled: boolean;
}) {
  return (
    <Providers>
      <View style={layoutStyles.stage}>
        <WorkspaceFileDraggable
          serverId="srv-1"
          workspaceId="ws-source"
          path="src/guarded.ts"
          style={layoutStyles.source}
          testID="guarded-source"
        >
          <Text>guarded.ts</Text>
        </WorkspaceFileDraggable>
        <WorkspaceFileDropZone style={layoutStyles.target} testID="guarded-drop">
          <DropConsumer
            serverId="srv-1"
            workspaceId={targetWorkspaceId}
            disabled={sinkDisabled}
            onWorkspaceDrop={recordWorkspaceDrop}
          />
        </WorkspaceFileDropZone>
      </View>
    </Providers>
  );
}

// The menu needs the app keybindings, which are read through a query.
const queryClient = new QueryClient();

function TouchProviders({ children }: { children: ReactNode }) {
  return (
    <PointerCapabilitiesProvider value={TOUCH_POINTER_SOURCE}>
      <QueryClientProvider client={queryClient}>
        <CoreActionsProvider>
          <Providers>{children}</Providers>
        </CoreActionsProvider>
      </QueryClientProvider>
    </PointerCapabilitiesProvider>
  );
}

function FileRowWithMenu({ name }: { name: string }) {
  return (
    <ContextMenu>
      <ContextMenuTrigger style={layoutStyles.row}>
        <WorkspaceFileDraggable
          serverId="srv-1"
          workspaceId="ws-1"
          path={`src/${name}.ts`}
          style={layoutStyles.fill}
          testID={`${name}-row`}
        >
          <Text>{name}</Text>
        </WorkspaceFileDraggable>
      </ContextMenuTrigger>
      <ContextMenuContent testID={`${name}-row-menu`}>
        <Text>Copy path</Text>
      </ContextMenuContent>
    </ContextMenu>
  );
}

function FileRowsWithMenuHarness() {
  return (
    <TouchProviders>
      <View style={layoutStyles.stage}>
        <View style={layoutStyles.rows}>
          <FileRowWithMenu name="held" />
          <FileRowWithMenu name="other" />
        </View>
        <WorkspaceFileDropZone style={layoutStyles.target} testID="held-drop">
          <DropConsumer serverId="srv-1" workspaceId="ws-1" onWorkspaceDrop={recordWorkspaceDrop} />
        </WorkspaceFileDropZone>
      </View>
    </TouchProviders>
  );
}

describe("holding a file row with a finger", () => {
  const menu = () => page.getByTestId("held-row-menu");
  const preview = () => page.getByTestId("workspace-file-drag-preview");

  async function holdRow() {
    await setTestViewport(1280, 800);
    act(() => root?.render(<FileRowsWithMenuHarness />));
    const row = byTestId("held-row");
    const from = elementCenter(row);
    const to = elementCenter(byTestId("held-drop"));
    const finger = await holdTouch(row, 1);
    return { finger, dx: to.x - from.x, dy: to.y - from.y };
  }

  const heldFile = {
    kind: "workspace_file",
    path: "src/held.ts",
    selection: { kind: "whole_file" },
  };

  it("opens the file menu when the finger trembles in place, without dragging the file", async () => {
    const { finger } = await holdRow();
    finger.moveBy(2, 1);
    finger.longPress();
    await expect.element(menu()).toBeVisible();
    await expect.element(preview()).not.toBeInTheDocument();

    finger.release();
    await expect.element(menu()).toBeVisible();
    expect(workspaceDrops).toEqual([]);
  });

  it("drags the file to the composer when the finger moves before the menu opens", async () => {
    const { finger, dx, dy } = await holdRow();
    finger.moveBy(0, 12);
    await expect.element(preview()).toBeVisible();
    finger.longPress();
    await expect.element(menu()).not.toBeInTheDocument();

    finger.moveBy(dx, dy);
    finger.release();
    expect(workspaceDrops).toEqual([heldFile]);
  });

  function rightClick(target: Element): { browserMenuOpens: boolean } {
    let browserMenuOpens = false;
    act(() => {
      const { x, y } = elementCenter(target);
      const hit = document.elementFromPoint(x, y);
      if (!hit || !target.contains(hit)) throw new Error("Something covers the right-click target");
      browserMenuOpens = hit.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y }),
      );
    });
    return { browserMenuOpens };
  }

  it("leaves right clicks outside the held row alone", async () => {
    const { finger } = await holdRow();
    expect(rightClick(byTestId("held-drop"))).toEqual({ browserMenuOpens: true });

    finger.moveBy(0, 12);
    await expect.element(preview()).toBeVisible();
    rightClick(byTestId("other-row"));
    await expect.element(page.getByTestId("other-row-menu")).toBeVisible();
    finger.release();
    await expect.element(page.getByTestId("other-row-menu")).toBeVisible();
  });

  it("keeps the held row's menu closed while it drags, even after another row is released", async () => {
    const { finger } = await holdRow();
    const second = await holdTouch(byTestId("other-row"), 2);
    second.release();
    finger.moveBy(0, 12);
    await expect.element(preview()).toBeVisible();
    finger.longPress();
    await expect.element(menu()).not.toBeInTheDocument();
    finger.release();
  });

  it("closes the open file menu and drags the file once the finger moves on", async () => {
    const { finger, dx, dy } = await holdRow();
    finger.longPress();
    await expect.element(menu()).toBeVisible();

    finger.moveBy(0, 31);
    await expect.element(preview()).toBeVisible();
    await expect.element(menu()).not.toBeInTheDocument();

    finger.moveBy(dx, dy);
    finger.release();
    expect(workspaceDrops).toEqual([heldFile]);
  });
});

describe("WorkspaceFileDraggable and WorkspaceFileDropZone", () => {
  it("drags a workspace file with floating preview, shows ready/active drop feedback, and attaches on drop", async () => {
    await setTestViewport(1280, 800);

    act(() => {
      root?.render(
        <Providers>
          <View style={layoutStyles.stage}>
            <Pressable style={layoutStyles.source} onPress={recordRowPress} testID="file-row-press">
              <WorkspaceFileDraggable
                serverId="srv-1"
                workspaceId="ws-1"
                path="packages/app/src/index.ts"
                selection={LINE_RANGE_SELECTION}
                style={layoutStyles.fill}
                testID="file-row-drag"
              >
                <Text>index.ts</Text>
              </WorkspaceFileDraggable>
            </Pressable>
            <FileDropZone style={layoutStyles.target}>
              <WorkspaceFileDropZone style={layoutStyles.fill} testID="chat-drop-zone">
                <DropConsumer
                  serverId="srv-1"
                  workspaceId="ws-1"
                  onWorkspaceDrop={recordWorkspaceDrop}
                  onOsDrop={recordOsDrop}
                />
              </WorkspaceFileDropZone>
            </FileDropZone>
          </View>
        </Providers>,
      );
    });

    const source = byTestId("file-row-drag");
    const target = byTestId("chat-drop-zone");
    const tgtPt = elementCenter(target);

    // Start drag outside the target: preview appears, ready ring shows, OS backdrop stays hidden.
    startPointerDrag(source, 1);
    expect(byTestId("workspace-file-drag-preview").textContent).toBe("index.ts");
    expect(
      document.querySelector('[data-testid="workspace-file-drop-backdrop-ready"]'),
    ).not.toBeNull();
    expect(Number.parseFloat(getComputedStyle(byTestId("file-drop-backdrop")).opacity)).toBe(0);

    // Hover over target: workspace-file drop backdrop becomes active.
    act(() => {
      firePointer(window, "pointermove", tgtPt.x, tgtPt.y, 1);
    });
    await vi.waitFor(() => {
      expect(
        Number.parseFloat(getComputedStyle(byTestId("workspace-file-drop-backdrop")).opacity),
      ).toBeGreaterThan(0.9);
    });
    expect(Number.parseFloat(getComputedStyle(byTestId("file-drop-backdrop")).opacity)).toBe(0);

    // Drop on target: attaches file with exact selection, does not trigger row onPress or OS drop.
    act(() => {
      firePointer(window, "pointerup", tgtPt.x, tgtPt.y, 1);
      source.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    });
    expect(workspaceDrops).toEqual([
      {
        kind: "workspace_file",
        path: "packages/app/src/index.ts",
        selection: LINE_RANGE_SELECTION,
      },
    ]);
    expect(rowPresses).toEqual([]);
    expect(osDrops).toEqual([]);
    expect(document.querySelector('[data-testid="workspace-file-drag-preview"]')).toBeNull();
  });

  it("disables workspace-file dragging on compact single-pane viewports while keeping presses intact", async () => {
    await setTestViewport(390, 844);

    act(() => {
      root?.render(
        <Providers>
          <View style={layoutStyles.stage}>
            <Pressable style={layoutStyles.source} onPress={recordCompactPress}>
              <WorkspaceFileDraggable
                serverId="srv-1"
                workspaceId="ws-1"
                path="src/compact.ts"
                style={layoutStyles.fill}
                testID="compact-source"
              >
                <Text>compact.ts</Text>
              </WorkspaceFileDraggable>
            </Pressable>
            <WorkspaceFileDropZone style={layoutStyles.target} testID="compact-drop">
              <DropConsumer
                serverId="srv-1"
                workspaceId="ws-1"
                onWorkspaceDrop={recordWorkspaceDrop}
              />
            </WorkspaceFileDropZone>
          </View>
        </Providers>,
      );
    });

    const source = byTestId("compact-source");
    dragElementTo(source, elementCenter(byTestId("compact-drop")), 2);
    expect(document.querySelector('[data-testid="workspace-file-drag-preview"]')).toBeNull();
    expect(workspaceDrops).toEqual([]);

    act(() => {
      source.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(rowPresses).toEqual(["compact-row"]);
  });

  it("rejects wrong-workspace drops, disabled sinks, and Escape-cancelled drags", async () => {
    await setTestViewport(1280, 800);

    // Wrong workspace: no ready ring, no backdrop, no drop.
    act(() => {
      root?.render(<GuardedHarness targetWorkspaceId="ws-other" sinkDisabled={false} />);
    });
    const source = byTestId("guarded-source");
    const tgtPt = elementCenter(byTestId("guarded-drop"));

    startPointerDrag(source, 3);
    act(() => {
      firePointer(window, "pointermove", tgtPt.x, tgtPt.y, 3);
    });
    expect(document.querySelector('[data-testid="workspace-file-drop-backdrop-ready"]')).toBeNull();
    expect(
      Number.parseFloat(getComputedStyle(byTestId("workspace-file-drop-backdrop")).opacity),
    ).toBe(0);
    act(() => {
      firePointer(window, "pointerup", tgtPt.x, tgtPt.y, 3);
    });
    expect(workspaceDrops).toEqual([]);

    // Matching workspace but disabled composer sink: rejected.
    act(() => {
      root?.render(<GuardedHarness targetWorkspaceId="ws-source" sinkDisabled={true} />);
    });
    dragElementTo(source, tgtPt, 4);
    expect(workspaceDrops).toEqual([]);

    // Matching enabled workspace cancelled with Escape: clears preview and does not drop.
    act(() => {
      root?.render(<GuardedHarness targetWorkspaceId="ws-source" sinkDisabled={false} />);
    });
    startPointerDrag(source, 5);
    act(() => {
      firePointer(window, "pointermove", tgtPt.x, tgtPt.y, 5);
    });
    expect(byTestId("workspace-file-drag-preview").textContent).toBe("guarded.ts");
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      firePointer(window, "pointerup", tgtPt.x, tgtPt.y, 5);
    });
    expect(document.querySelector('[data-testid="workspace-file-drag-preview"]')).toBeNull();
    expect(workspaceDrops).toEqual([]);
  });

  it("keeps FileDropZone isolated to external OS files while coexisting with WorkspaceFileDropZone", async () => {
    await setTestViewport(1280, 800);

    await act(async () => {
      root?.render(
        <Providers>
          <View style={layoutStyles.stage}>
            <FileDropZone style={layoutStyles.target}>
              <WorkspaceFileDropZone style={layoutStyles.fill} testID="coexist-zone">
                <DropConsumer
                  serverId="srv-1"
                  workspaceId="ws-1"
                  onWorkspaceDrop={recordWorkspaceDrop}
                  onOsDrop={recordOsDrop}
                />
              </WorkspaceFileDropZone>
            </FileDropZone>
          </View>
        </Providers>,
      );
    });

    const composerBody = byTestId("composer-body");

    // Complete legacy v1 workspace-file MIME drag without OS Files is rejected before drop.
    const legacyTransfer = new DataTransfer();
    legacyTransfer.setData(
      "application/x-paseo-workspace-file+json",
      JSON.stringify({
        version: 1,
        serverId: "srv-1",
        workspaceId: "ws-1",
        attachment: {
          kind: "workspace_file",
          path: "src/app.ts",
          selection: { kind: "whole_file" },
        },
      }),
    );
    act(() => {
      composerBody.dispatchEvent(
        new DragEvent("dragenter", {
          bubbles: true,
          cancelable: true,
          dataTransfer: legacyTransfer,
        }),
      );
      composerBody.dispatchEvent(
        new DragEvent("dragover", {
          bubbles: true,
          cancelable: true,
          dataTransfer: legacyTransfer,
        }),
      );
    });
    expect(legacyTransfer.dropEffect).toBe("none");
    expect(Number.parseFloat(getComputedStyle(byTestId("file-drop-backdrop")).opacity)).toBe(0);
    act(() => {
      composerBody.dispatchEvent(
        new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: legacyTransfer }),
      );
    });
    expect(workspaceDrops).toEqual([]);
    expect(osDrops).toEqual([]);

    // Real OS File drop still routes to FileDropZone cleanly.
    const osTransfer = new DataTransfer();
    osTransfer.items.add(new File(["hello"], "external.txt", { type: "text/plain" }));
    act(() => {
      composerBody.dispatchEvent(
        new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: osTransfer }),
      );
    });
    await vi.waitFor(() => {
      expect(
        Number.parseFloat(getComputedStyle(byTestId("file-drop-backdrop")).opacity),
      ).toBeGreaterThan(0.9);
    });
    act(() => {
      composerBody.dispatchEvent(
        new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: osTransfer }),
      );
    });
    expect(osDrops).toHaveLength(1);
    expect(osDrops[0]?.[0]?.kind).toBe("web-file");
    expect(workspaceDrops).toEqual([]);
  });
});
