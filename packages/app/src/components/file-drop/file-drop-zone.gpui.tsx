import { useCallback, useMemo } from "react";
import { View, type ViewProps } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { FileDropContext } from "./context";
import { deliverDroppedPaths, normalizeDroppedPaths } from "./deliver-dropped-paths";
import { FileDropBackdrop } from "./file-drop-backdrop";
import { useFileDropZoneController } from "./use-file-drop-zone-controller";
import type { DroppedPathItem, FileDropZoneProps } from "./types";

export interface GpuiDroppedFile {
  path?: string;
  name?: string;
  size?: number;
  type?: string;
  isDirectory?: boolean;
}

export interface GpuiDragEvent {
  nativeEvent?: {
    files?: readonly GpuiDroppedFile[];
    /** Set only on in-app `draggable`/`droppable` view drags; absent on OS file drops. */
    source?: number;
  };
  stopPropagation?: () => void;
}

export interface GpuiDropViewProps {
  acceptsFiles: boolean;
  onDragEnter: (event: GpuiDragEvent) => void;
  onDragLeave: (event: GpuiDragEvent) => void;
  onDrop: (event: GpuiDragEvent) => void;
}

function isInAppDragEvent(event: GpuiDragEvent | undefined): boolean {
  return event?.nativeEvent?.source !== undefined;
}

function extractExternalFileItems(event: GpuiDragEvent | undefined): DroppedPathItem[] | null {
  if (isInAppDragEvent(event)) {
    return null;
  }
  const rawFiles = event?.nativeEvent?.files;
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
    return null;
  }
  const items = normalizeDroppedPaths(rawFiles);
  return items.length > 0 ? items : null;
}

export function useGpuiFileDropProps(
  controller: ReturnType<typeof useFileDropZoneController>,
  disabled: boolean,
): GpuiDropViewProps {
  const { isDragging, suppressed, hasSink, getSink, disabledRef } = controller;

  const handleDragEnter = useCallback(
    (event: GpuiDragEvent) => {
      const items = extractExternalFileItems(event);
      if (!items) {
        return;
      }
      event.stopPropagation?.();
      if (disabledRef.current || suppressed.value || !hasSink.value) {
        return;
      }
      isDragging.value = true;
    },
    [disabledRef, hasSink, isDragging, suppressed],
  );

  const handleDragLeave = useCallback(
    (event: GpuiDragEvent) => {
      if (isInAppDragEvent(event)) {
        return;
      }
      event.stopPropagation?.();
      isDragging.value = false;
    },
    [isDragging],
  );

  const handleDrop = useCallback(
    (event: GpuiDragEvent) => {
      const items = extractExternalFileItems(event);
      if (!items) {
        return;
      }
      event.stopPropagation?.();
      // GPUI delivers `onDrop` with no trailing `onDragLeave`.
      isDragging.value = false;

      if (disabledRef.current || suppressed.value) {
        return;
      }
      const sink = getSink();
      if (!sink) {
        return;
      }

      void deliverDroppedPaths({ items, sink });
    },
    [disabledRef, getSink, isDragging, suppressed],
  );

  return useMemo<GpuiDropViewProps>(
    () => ({
      acceptsFiles: !disabled,
      onDragEnter: handleDragEnter,
      onDragLeave: handleDragLeave,
      onDrop: handleDrop,
    }),
    [disabled, handleDragEnter, handleDragLeave, handleDrop],
  );
}

/**
 * GPUI desktop implementation of FileDropZone. Uses GPUI's native `acceptsFiles` View prop
 * and bubbling drag events (`onDragEnter`, `onDragLeave`, `onDrop`) while filtering out
 * in-app `draggable`/`droppable` view drags (which carry `source` and empty `files`).
 */
export function FileDropZone({ children, disabled = false, style }: FileDropZoneProps) {
  const controller = useFileDropZoneController({ disabled });
  const gpuiDropProps = useGpuiFileDropProps(controller, disabled);
  const targetStyle = useMemo(() => [styles.target, style], [style]);

  return (
    <FileDropContext.Provider value={controller.ctx}>
      <View style={targetStyle} {...(gpuiDropProps as ViewProps)}>
        {children}
        <FileDropBackdrop />
      </View>
    </FileDropContext.Provider>
  );
}

const styles = StyleSheet.create({
  target: {
    position: "relative",
  },
});
