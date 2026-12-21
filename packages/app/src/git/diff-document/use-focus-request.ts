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
export function useDiffFocusRequest<T extends { path: string }>(input: {
  mode: DiffDocumentProps["mode"];
  /** Files currently available to scroll to; retries automatically when the target file arrives. */
  files: readonly T[];
  collapsedFilePaths: ReadonlySet<string>;
  onToggleFile: (path: string) => void;
  scrollToFile: (file: T) => boolean;
}): void {
  const { mode, files, collapsedFilePaths, onToggleFile, scrollToFile } = input;
  const focusPath = mode.kind === "working" ? mode.focusPath : undefined;
  const target = focusPath ? files.find((entry) => entry.path === focusPath) : undefined;
  const consumedFocusRef = useRef<string | null>(null);
  useEffect(() => {
    if (mode.kind !== "working" || !target) return;
    const requestKey = diffFocusRequestKey(target.path, mode.focusRequestId);
    if (consumedFocusRef.current === requestKey) return;
    if (collapsedFilePaths.has(target.path)) onToggleFile(target.path);
    if (!scrollToFile(target)) return;
    consumedFocusRef.current = requestKey;
    mode.onFocusConsumed?.(requestKey);
  }, [collapsedFilePaths, mode, onToggleFile, scrollToFile, target]);
}
