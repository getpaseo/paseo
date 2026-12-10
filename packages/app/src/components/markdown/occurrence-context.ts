import { createContext, useContext } from "react";

export interface MarkdownOccurrenceContextValue {
  /** Stable occurrence identity for a rendered timeline item across virtualization remounts. */
  occurrenceKey?: string;
  /** Timestamp (ms) of the rendered timeline item, used to reuse snapshots for completed history. */
  itemTimestampMs?: number;
}

export const MarkdownOccurrenceContext = createContext<MarkdownOccurrenceContextValue>({});

export function useMarkdownOccurrenceContext(): MarkdownOccurrenceContextValue {
  return useContext(MarkdownOccurrenceContext);
}
