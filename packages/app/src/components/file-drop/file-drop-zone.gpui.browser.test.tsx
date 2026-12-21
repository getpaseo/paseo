import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLocalFileAttachmentStore } from "@/attachments/local-file-attachment-store";
import { __setAttachmentStoreForTests } from "@/attachments/store";
import { createTestAttachmentFileSystem } from "@/attachments/test-attachment-file-system";
import type { ImageAttachment } from "@/composer/types";
import { i18n } from "@/i18n/i18next";
import { FileDropZone } from "./file-drop-zone.gpui";
import type { DroppedItem } from "./types";
import { useFileDrop } from "./use-file-drop";

interface CapturedDropViewProps {
  acceptsFiles?: boolean;
  onDragEnter?: (event: unknown) => void;
  onDragLeave?: (event: unknown) => void;
  onDrop?: (event: unknown) => void;
}

interface ReactFiberNode {
  memoizedProps?: Record<string, unknown>;
  return?: ReactFiberNode | null;
}

/**
 * Reads the GPUI-specific View props (`acceptsFiles`, `onDragEnter`, `onDragLeave`, `onDrop`)
 * passed by `FileDropZone` to its React Native `View` without mocking `react-native`.
 */
function readGpuiDropViewProps(rootElement: HTMLElement): CapturedDropViewProps {
  const backdrop = rootElement.querySelector('[data-testid="file-drop-backdrop"]');
  if (!backdrop) {
    throw new Error("Expected file-drop-backdrop to be mounted inside FileDropZone");
  }
  const fiberKey = Object.keys(backdrop).find((key) => key.startsWith("__reactFiber$"));
  if (!fiberKey) {
    throw new Error("Expected React fiber key on rendered DOM node");
  }
  let current = (backdrop as unknown as Record<string, ReactFiberNode | null>)[fiberKey] ?? null;
  while (current) {
    const props = current.memoizedProps;
    if (props && "acceptsFiles" in props) {
      return {
        acceptsFiles: props.acceptsFiles as boolean | undefined,
        onDragEnter: props.onDragEnter as ((event: unknown) => void) | undefined,
        onDragLeave: props.onDragLeave as ((event: unknown) => void) | undefined,
        onDrop: props.onDrop as ((event: unknown) => void) | undefined,
      };
    }
    current = current.return ?? null;
  }
  throw new Error("Expected an ancestor View receiving acceptsFiles from FileDropZone");
}

function makeDropEvent(
  files: Array<{
    path: string;
    name?: string;
    size?: number;
    type?: string;
    isDirectory?: boolean;
  }>,
  extra?: { source?: number },
) {
  const stopPropagation = vi.fn();
  return {
    nativeEvent: {
      x: 120,
      y: 80,
      pageX: 240,
      pageY: 160,
      files: files.map((file) => ({
        path: file.path,
        name: file.name ?? file.path.split("/").at(-1) ?? file.path,
        size: file.size ?? 16,
        type: file.type ?? "",
        isDirectory: file.isDirectory ?? false,
      })),
      ...(extra?.source !== undefined ? { source: extra.source } : {}),
    },
    stopPropagation,
  };
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(async () => {
  vi.stubGlobal("React", React);
  await i18n.changeLanguage("en");
  container = document.createElement("div");
  container.style.cssText = "width: 600px; height: 400px; position: relative;";
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
  }
  container?.remove();
  root = null;
  container = null;
  __setAttachmentStoreForTests(null);
  vi.unstubAllGlobals();
});

function dropView(): CapturedDropViewProps {
  if (!container) {
    throw new Error("Test container not mounted");
  }
  return readGpuiDropViewProps(container);
}

function backdropOpacity(): number {
  const el = container?.querySelector('[data-testid="file-drop-backdrop"]');
  if (!el) {
    throw new Error("Expected file-drop-backdrop to be mounted");
  }
  return Number.parseFloat(getComputedStyle(el).opacity);
}

describe("FileDropZone (GPUI)", () => {
  it("shows the drop backdrop on OS drag enter and hides it on drag leave and disable", async () => {
    function Harness({ zoneDisabled = false }: { zoneDisabled?: boolean }) {
      return (
        <FileDropZone disabled={zoneDisabled}>
          <DropSink />
        </FileDropZone>
      );
    }

    function DropSink() {
      useFileDrop({ onFiles: () => {}, onGenericFiles: () => {} });
      return <Text>Agent pane</Text>;
    }

    act(() => {
      root?.render(<Harness />);
    });

    expect(dropView().acceptsFiles).toBe(true);
    expect(backdropOpacity()).toBe(0);

    const enterEvent = makeDropEvent([{ path: "/Users/mo/Desktop/shot.png", type: "image/png" }]);
    act(() => {
      dropView().onDragEnter?.(enterEvent);
    });
    expect(enterEvent.stopPropagation).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(backdropOpacity()).toBeGreaterThan(0.9));

    const leaveEvent = makeDropEvent([{ path: "/Users/mo/Desktop/shot.png", type: "image/png" }]);
    act(() => {
      dropView().onDragLeave?.(leaveEvent);
    });
    expect(leaveEvent.stopPropagation).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(backdropOpacity()).toBeLessThan(0.05));

    // Re-enter, then disable the zone mid-drag: backdrop must clear and acceptsFiles becomes false.
    act(() => {
      dropView().onDragEnter?.(
        makeDropEvent([{ path: "/Users/mo/Desktop/notes.txt", type: "text/plain" }]),
      );
    });
    await vi.waitFor(() => expect(backdropOpacity()).toBeGreaterThan(0.9));

    act(() => {
      root?.render(<Harness zoneDisabled />);
    });
    expect(dropView().acceptsFiles).toBe(false);
    await vi.waitFor(() => expect(backdropOpacity()).toBeLessThan(0.05));
  });

  it("ignores in-app view drags and suppressed or sinkless zones", async () => {
    const onFiles = vi.fn();
    const onGenericFiles = vi.fn();

    function SuppressedHarness({ suppressed }: { suppressed: boolean }) {
      return (
        <FileDropZone>
          <Sink suppressed={suppressed} />
        </FileDropZone>
      );
    }

    function Sink({ suppressed }: { suppressed: boolean }) {
      useFileDrop({ onFiles, onGenericFiles }, { disabled: suppressed });
      return <Text>Composer</Text>;
    }

    // Suppressed sink rejects drag enter and drop cleanly.
    act(() => {
      root?.render(<SuppressedHarness suppressed={true} />);
    });

    act(() => {
      dropView().onDragEnter?.(makeDropEvent([{ path: "/Users/mo/Desktop/a.txt" }]));
    });
    expect(backdropOpacity()).toBe(0);

    act(() => {
      dropView().onDrop?.(makeDropEvent([{ path: "/Users/mo/Desktop/a.txt" }]));
    });
    expect(onGenericFiles).not.toHaveBeenCalled();
    expect(onFiles).not.toHaveBeenCalled();

    // Active sink ignores bubbling in-app view drags (empty files + source tag) without stopping propagation.
    act(() => {
      root?.render(<SuppressedHarness suppressed={false} />);
    });

    const inAppEnter = makeDropEvent([], { source: 42 });
    act(() => {
      dropView().onDragEnter?.(inAppEnter);
    });
    expect(inAppEnter.stopPropagation).not.toHaveBeenCalled();
    expect(backdropOpacity()).toBe(0);

    const inAppDrop = makeDropEvent([], { source: 42 });
    act(() => {
      dropView().onDrop?.(inAppDrop);
    });
    expect(inAppDrop.stopPropagation).not.toHaveBeenCalled();
    expect(onGenericFiles).not.toHaveBeenCalled();
  });

  it("persists dropped raster images and forwards desktop paths to the active sink", async () => {
    const fs = createTestAttachmentFileSystem();
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const txtBytes = new Uint8Array([104, 101, 108, 108, 111]);
    fs.setFile("file:///Users/mo/Desktop/screenshot.png", pngBytes);
    fs.setFile("file:///Users/mo/Desktop/spec.md", txtBytes);
    fs.setDirectory("file:///Users/mo/Desktop/ignored-folder");

    const store = createLocalFileAttachmentStore({
      storageType: "native-file",
      baseDirectoryName: "paseo-native-attachments",
      fileSystem: fs,
      resolvePreviewUrl: async (attachment) => `file://${attachment.storageKey}`,
    });
    __setAttachmentStoreForTests(store);

    const receivedGenericBatches: DroppedItem[][] = [];
    let latestImages: ImageAttachment[] = [];

    function ComposerDropHarness() {
      const [images, setImages] = useState<ImageAttachment[]>([]);
      latestImages = images;

      useFileDrop({
        onFiles: (nextImages) => {
          setImages((prev) => [...prev, ...nextImages]);
        },
        onGenericFiles: (items) => {
          receivedGenericBatches.push(items);
        },
      });

      return <Text testID="image-count">{images.length}</Text>;
    }

    act(() => {
      root?.render(
        <FileDropZone>
          <ComposerDropHarness />
        </FileDropZone>,
      );
    });

    const draggedFiles = [
      { path: "/Users/mo/Desktop/screenshot.png", type: "image/png" },
      { path: "/Users/mo/Desktop/spec.md", type: "text/markdown" },
      { path: "/Users/mo/Desktop/ignored-folder", isDirectory: true },
    ];

    act(() => {
      dropView().onDragEnter?.(makeDropEvent(draggedFiles));
    });
    await vi.waitFor(() => expect(backdropOpacity()).toBeGreaterThan(0.9));

    const dropEvent = makeDropEvent(draggedFiles);
    act(() => {
      dropView().onDrop?.(dropEvent);
    });
    expect(dropEvent.stopPropagation).toHaveBeenCalledTimes(1);

    // Drop clears the backdrop with no separate dragLeave needed.
    await vi.waitFor(() => expect(backdropOpacity()).toBeLessThan(0.05));

    // Raster image is persisted to the native file store with its filename and byte size.
    await vi.waitFor(() => expect(latestImages).toHaveLength(1));
    expect(latestImages[0]?.mimeType).toBe("image/png");
    expect(latestImages[0]?.fileName).toBe("screenshot.png");
    expect(latestImages[0]?.byteSize).toBe(pngBytes.byteLength);

    // Raw desktop path items (preserving directory flag) reach the generic handler.
    expect(receivedGenericBatches).toEqual([
      [
        { kind: "desktop-path", path: "/Users/mo/Desktop/screenshot.png" },
        { kind: "desktop-path", path: "/Users/mo/Desktop/spec.md" },
        { kind: "desktop-path", path: "/Users/mo/Desktop/ignored-folder", isDirectory: true },
      ],
    ]);
  });
});
