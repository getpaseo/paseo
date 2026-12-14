import { createContext, createElement, useCallback, useContext, type ReactNode } from "react";

export interface MarkdownOccurrenceContextValue {
  /** Stable occurrence identity for a rendered timeline item across virtualization remounts. */
  occurrenceKey?: string;
  /** Timestamp (ms) of the rendered timeline item, used to reuse snapshots for completed history. */
  itemTimestampMs?: number;
  /** True for mutable surfaces (previews, plugin screens/panels) that retain while mounted and revalidate via ifRevision when reopened. */
  ephemeral?: boolean;
}

export const MarkdownOccurrenceContext = createContext<MarkdownOccurrenceContextValue>({});

export function useMarkdownOccurrenceContext(): MarkdownOccurrenceContextValue {
  return useContext(MarkdownOccurrenceContext);
}

/** Rebuilds the enclosing Markdown occurrence context across React Native portals. */
export function useMarkdownOccurrenceBridge() {
  const value = useMarkdownOccurrenceContext();
  return useCallback(
    (children: ReactNode) => createElement(MarkdownOccurrenceContext.Provider, { value }, children),
    [value],
  );
}
