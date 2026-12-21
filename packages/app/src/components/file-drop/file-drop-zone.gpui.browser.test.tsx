import React, { act, type ReactNode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text, View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLocalFileAttachmentStore } from "@/attachments/local-file-attachment-store";
import { __setAttachmentStoreForTests } from "@/attachments/store";
import { createTestAttachmentFileSystem } from "@/attachments/test-attachment-file-system";
import type { ImageAttachment } from "@/composer/types";
import { i18n } from "@/i18n/i18next";
import { FileDropContext } from "./context";
import { FileDropBackdrop } from "./file-drop-backdrop";
import {
  FileDropZone,
  type GpuiDragEvent,
  type GpuiDropViewProps,
  useGpuiFileDropProps,
} from "./file-drop-zone.gpui";
import type { DroppedItem } from "./types";
import { useFileDrop } from "./use-file-drop";
import { useFileDropZoneController } from "./use-file-drop-zone-controller";

function makeDropEvent(
  files: Array<{
    path: string;
    name?: string;
    size?: number;
    type?: string;
    isDirectory?: boolean;
  }>,
  extra?: { source?: number },
): GpuiDragEvent & { stopPropagation: ReturnType<typeof vi.fn> } {
  const stopPropagation = vi.fn();
  return {
    nativeEvent: {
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
let latestDropProps: GpuiDropViewProps | null = null;

const DROP_ZONE_STYLE = { position: "relative" } as const;

function TypedGpuiDropZone({
  children,
  disabled = false,
}: {
  children: ReactNode;
  disabled?: boolean;
}) {
  const controller = useFileDropZoneController({ disabled });
  const dropProps = useGpuiFileDropProps(controller, disabled);
  latestDropProps = dropProps;

  return (
    <FileDropContext.Provider value={controller.ctx}>
      <View style={DROP_ZONE_STYLE}>
        {children}
        <FileDropBackdrop />
      </View>
    </FileDropContext.Provider>
  );
}

beforeEach(async () => {
  vi.stubGlobal("React", React);
  await i18n.changeLanguage("en");
  latestDropProps = null;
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
  latestDropProps = null;
  __setAttachmentStoreForTests(null);
  vi.unstubAllGlobals();
});

function dropTarget(): GpuiDropViewProps {
  if (!latestDropProps) {
    throw new Error("Expected TypedGpuiDropZone to be mounted");
  }
  return latestDropProps;
}

function backdropOpacity(): number {
  const el = container?.querySelector('[data-testid="file-drop-backdrop"]');
  if (!el) {
    throw new Error("Expected file-drop-backdrop to be mounted");
  }
  return Number.parseFloat(getComputedStyle(el).opacity);
}

describe("FileDropZone (GPUI)", () => {
  it("mounts the hidden drop backdrop inside the production FileDropZone component", () => {
    act(() => {
      root?.render(
        <FileDropZone>
          <Text>Agent pane</Text>
        </FileDropZone>,
      );
    });

    expect(backdropOpacity()).toBe(0);
  });

  it("shows the drop backdrop on OS drag enter and hides it on drag leave and disable", async () => {
    function Harness({ zoneDisabled = false }: { zoneDisabled?: boolean }) {
      return (
        <TypedGpuiDropZone disabled={zoneDisabled}>
          <DropSink />
        </TypedGpuiDropZone>
      );
    }

    function DropSink() {
      useFileDrop({ onFiles: () => {}, onGenericFiles: () => {} });
      return <Text>Agent pane</Text>;
    }

    act(() => {
      root?.render(<Harness />);
    });

    expect(dropTarget().acceptsFiles).toBe(true);
    expect(backdropOpacity()).toBe(0);

    const enterEvent = makeDropEvent([{ path: "/Users/mo/Desktop/shot.png", type: "image/png" }]);
    act(() => {
      dropTarget().onDragEnter(enterEvent);
    });
    expect(enterEvent.stopPropagation).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(backdropOpacity()).toBeGreaterThan(0.9));

    const leaveEvent = makeDropEvent([{ path: "/Users/mo/Desktop/shot.png", type: "image/png" }]);
    act(() => {
      dropTarget().onDragLeave(leaveEvent);
    });
    expect(leaveEvent.stopPropagation).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(backdropOpacity()).toBeLessThan(0.05));

    // Re-enter, then disable the zone mid-drag: backdrop must clear and acceptsFiles becomes false.
    act(() => {
      dropTarget().onDragEnter(
        makeDropEvent([{ path: "/Users/mo/Desktop/notes.txt", type: "text/plain" }]),
      );
    });
    await vi.waitFor(() => expect(backdropOpacity()).toBeGreaterThan(0.9));

    act(() => {
      root?.render(<Harness zoneDisabled />);
    });
    expect(dropTarget().acceptsFiles).toBe(false);
    await vi.waitFor(() => expect(backdropOpacity()).toBeLessThan(0.05));
  });

  it("ignores sinkless zones, suppressed sinks, and bubbling in-app view drags", () => {
    const onFiles = vi.fn();
    const onGenericFiles = vi.fn();

    // True sinkless zone (e.g. archived agent with no useFileDrop consumer mounted).
    act(() => {
      root?.render(
        <TypedGpuiDropZone>
          <Text>Archived agent</Text>
        </TypedGpuiDropZone>,
      );
    });

    const sinklessEnter = makeDropEvent([{ path: "/Users/mo/Desktop/a.txt" }]);
    act(() => {
      dropTarget().onDragEnter(sinklessEnter);
    });
    expect(sinklessEnter.stopPropagation).toHaveBeenCalledTimes(1);
    expect(backdropOpacity()).toBe(0);

    const sinklessDrop = makeDropEvent([{ path: "/Users/mo/Desktop/a.txt" }]);
    act(() => {
      dropTarget().onDrop(sinklessDrop);
    });
    expect(sinklessDrop.stopPropagation).toHaveBeenCalledTimes(1);

    function SuppressedHarness({ suppressed }: { suppressed: boolean }) {
      return (
        <TypedGpuiDropZone>
          <Sink suppressed={suppressed} />
        </TypedGpuiDropZone>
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
      dropTarget().onDragEnter(makeDropEvent([{ path: "/Users/mo/Desktop/a.txt" }]));
    });
    expect(backdropOpacity()).toBe(0);

    act(() => {
      dropTarget().onDrop(makeDropEvent([{ path: "/Users/mo/Desktop/a.txt" }]));
    });
    expect(onGenericFiles).not.toHaveBeenCalled();
    expect(onFiles).not.toHaveBeenCalled();

    // Active sink ignores bubbling in-app view drags (empty files + source tag) without stopping propagation.
    act(() => {
      root?.render(<SuppressedHarness suppressed={false} />);
    });

    const inAppEnter = makeDropEvent([], { source: 42 });
    act(() => {
      dropTarget().onDragEnter(inAppEnter);
    });
    expect(inAppEnter.stopPropagation).not.toHaveBeenCalled();
    expect(backdropOpacity()).toBe(0);

    const inAppLeave = makeDropEvent([], { source: 42 });
    act(() => {
      dropTarget().onDragLeave(inAppLeave);
    });
    expect(inAppLeave.stopPropagation).not.toHaveBeenCalled();

    const inAppDrop = makeDropEvent([], { source: 42 });
    act(() => {
      dropTarget().onDrop(inAppDrop);
    });
    expect(inAppDrop.stopPropagation).not.toHaveBeenCalled();
    expect(onGenericFiles).not.toHaveBeenCalled();
  });

  it("persists dropped raster images to the captured sink even if the active sink switches mid-persist", async () => {
    const fs = createTestAttachmentFileSystem();
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const txtBytes = new Uint8Array([104, 101, 108, 108, 111]);
    fs.setFile("file:///Users/mo/Desktop/screenshot.png", pngBytes);
    fs.setFile("file:///Users/mo/Desktop/spec.md", txtBytes);
    fs.setDirectory("file:///Users/mo/Desktop/ignored-folder");

    let releaseCopy!: () => void;
    const copyGate = new Promise<void>((resolve) => {
      releaseCopy = resolve;
    });
    const gatedFs = {
      ...fs,
      async copy(input: { from: string; to: string }) {
        await copyGate;
        await fs.copy(input);
      },
    };

    const store = createLocalFileAttachmentStore({
      storageType: "native-file",
      baseDirectoryName: "paseo-native-attachments",
      fileSystem: gatedFs,
      resolvePreviewUrl: async (attachment) => `file://${attachment.storageKey}`,
    });
    __setAttachmentStoreForTests(store);

    const sinkAGeneric: DroppedItem[][] = [];
    const sinkAImages: ImageAttachment[][] = [];
    const sinkBImages: ImageAttachment[][] = [];

    function SinkA() {
      useFileDrop({
        onFiles: (images) => {
          sinkAImages.push(images);
        },
        onGenericFiles: (items) => {
          sinkAGeneric.push(items);
        },
      });
      return <Text>Agent A</Text>;
    }

    function SinkB() {
      useFileDrop({
        onFiles: (images) => {
          sinkBImages.push(images);
        },
      });
      return <Text>Agent B</Text>;
    }

    function SwitchableHarness({ active }: { active: "a" | "b" }) {
      const [count] = useState(0);
      return (
        <TypedGpuiDropZone>
          {active === "a" ? <SinkA /> : <SinkB />}
          <Text>{count}</Text>
        </TypedGpuiDropZone>
      );
    }

    act(() => {
      root?.render(<SwitchableHarness active="a" />);
    });

    const draggedFiles = [
      { path: "/Users/mo/Desktop/screenshot.png", type: "image/png" },
      { path: "/Users/mo/Desktop/spec.md", type: "text/markdown" },
      { path: "/Users/mo/Desktop/ignored-folder", isDirectory: true },
    ];

    act(() => {
      dropTarget().onDragEnter(makeDropEvent(draggedFiles));
    });
    await vi.waitFor(() => expect(backdropOpacity()).toBeGreaterThan(0.9));

    const dropEvent = makeDropEvent(draggedFiles);
    act(() => {
      dropTarget().onDrop(dropEvent);
    });
    expect(dropEvent.stopPropagation).toHaveBeenCalledTimes(1);

    // Drop clears the backdrop with no separate dragLeave needed.
    await vi.waitFor(() => expect(backdropOpacity()).toBeLessThan(0.05));

    // Switch active sink while image persistence is still pending.
    act(() => {
      root?.render(<SwitchableHarness active="b" />);
    });

    releaseCopy();

    await vi.waitFor(() => expect(sinkAImages).toHaveLength(1));
    expect(sinkAImages[0]?.[0]?.mimeType).toBe("image/png");
    expect(sinkAImages[0]?.[0]?.fileName).toBe("screenshot.png");
    expect(sinkAImages[0]?.[0]?.byteSize).toBe(pngBytes.byteLength);
    expect(sinkBImages).toEqual([]);

    expect(sinkAGeneric).toEqual([
      [
        { kind: "desktop-path", path: "/Users/mo/Desktop/screenshot.png" },
        { kind: "desktop-path", path: "/Users/mo/Desktop/spec.md" },
        { kind: "desktop-path", path: "/Users/mo/Desktop/ignored-folder", isDirectory: true },
      ],
    ]);
  });
});
