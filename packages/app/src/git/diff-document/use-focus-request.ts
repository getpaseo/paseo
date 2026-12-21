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
  /** Files currently available to scroll to; retries automatically when the target file arrives. */
  files: readonly { path: string }[];
  collapsedFilePaths: ReadonlySet<string>;
  onToggleFile: (path: string) => void;
  scrollToFile: (path: string) => boolean;
}): void {
  const { mode, files, collapsedFilePaths, onToggleFile, scrollToFile } = input;
  const focusPath = mode.kind === "working" ? mode.focusPath : undefined;
  const targetAvailable = Boolean(focusPath && files.some((entry) => entry.path === focusPath));
  const consumedFocusRef = useRef<string | null>(null);
  useEffect(() => {
    if (mode.kind !== "working" || !focusPath || !targetAvailable) return;
    const requestKey = diffFocusRequestKey(focusPath, mode.focusRequestId);
    if (consumedFocusRef.current === requestKey) return;
    if (collapsedFilePaths.has(focusPath)) onToggleFile(focusPath);
    if (!scrollToFile(focusPath)) return;
    consumedFocusRef.current = requestKey;
    mode.onFocusConsumed?.(requestKey);
  }, [collapsedFilePaths, focusPath, mode, onToggleFile, scrollToFile, targetAvailable]);
}
