import type { ReactNode } from "react";
import {
  MARKDOWN_COPY_FENCE_SOURCE_ATTRIBUTE,
  MARKDOWN_COPY_LANGUAGE_ATTRIBUTE,
} from "@/assistant-selection-copy/markup";
import { isWeb } from "@/constants/platform";

/**
 * The attributes of an element that stands in for a fence, so copying across it takes the source
 * from them.
 */
export function fenceSourceAttributes({ code, language }: { code: string; language: string }) {
  return {
    [MARKDOWN_COPY_FENCE_SOURCE_ATTRIBUTE]: code,
    [MARKDOWN_COPY_LANGUAGE_ATTRIBUTE]: language,
  };
}

const WRAPPER_STYLE = { display: "contents" } as const;

/** Marks all of `children` as the drawing of one fence. */
export function FenceDrawing({
  code,
  language,
  children,
}: {
  code: string;
  language: string;
  children: ReactNode;
}) {
  if (!isWeb) return children;
  return (
    <div style={WRAPPER_STYLE} {...fenceSourceAttributes({ code, language })}>
      {children}
    </div>
  );
}
