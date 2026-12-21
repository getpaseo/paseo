import { useEffect, useRef } from "react";
import type { DiffDocumentProps } from "./types";

/** Stable identity for a scroll-to-file request, shared between caller and renderers. */
export function diffFocusRequestKey(focusPath: string, focusRequestId?: number): string {
  return `${focusRequestId ?? "initial"}:${focusPath}`;
}

/**
 * Runs a working diff's scroll-to-file request once per request key, expanding the target file
 * if collapsed and acknowledging completion once the renderer scrolls to it.
 */
export function useDiffFocusRequest(input: {
  mode: DiffDocumentProps["mode"];
  collapsedFilePaths: ReadonlySet<string>;
  onToggleFile: (path: string) => void;
  scrollToFile: (path: string) => boolean;
}): void {
  const { mode, collapsedFilePaths, onToggleFile, scrollToFile } = input;
  const consumedFocusRef = useRef<string | null>(null);
  useEffect(() => {
    if (mode.kind !== "working" || !mode.focusPath) return;
    const focusPath = mode.focusPath;
    const requestKey = diffFocusRequestKey(focusPath, mode.focusRequestId);
    if (consumedFocusRef.current === requestKey) return;
    if (collapsedFilePaths.has(focusPath)) onToggleFile(focusPath);
    if (!scrollToFile(focusPath)) return;
    consumedFocusRef.current = requestKey;
    mode.onFocusConsumed?.(requestKey);
  }, [collapsedFilePaths, mode, onToggleFile, scrollToFile]);
}
