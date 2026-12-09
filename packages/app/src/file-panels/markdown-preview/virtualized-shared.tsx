import { memo, type ComponentProps } from "react";
import { FileMarkdownPreview } from ".";
import type { MarkdownPreviewChunk } from "./chunks";
import type { MarkdownFrontMatterRow } from "./document";

export interface VirtualizedMarkdownPreviewProps extends Omit<
  ComponentProps<typeof FileMarkdownPreview>,
  "source" | "partIndex"
> {
  chunks: MarkdownPreviewChunk[];
  frontMatter: MarkdownFrontMatterRow[];
  onReady: () => void;
}

const EMPTY_FRONT_MATTER: MarkdownFrontMatterRow[] = [];

export const MarkdownPreviewRow = memo(function MarkdownPreviewRow({
  text,
  index,
  frontMatter,
  ...props
}: Omit<VirtualizedMarkdownPreviewProps, "chunks" | "onReady"> & { text: string; index: number }) {
  return (
    <FileMarkdownPreview
      {...props}
      source={text}
      partIndex={index}
      frontMatter={index === 0 ? frontMatter : EMPTY_FRONT_MATTER}
    />
  );
});

// Estimate only: both lists replace this with measured, wrapping-aware row heights.
export function estimateMarkdownChunkHeight(text: string): number {
  return Math.max(100, (text.split(/\r\n|\r|\n/).length + text.length / 85) * 20);
}
