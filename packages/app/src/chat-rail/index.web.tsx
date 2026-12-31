import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { CHAT_OUTLINE_MIN_PANEL_WIDTH } from "@/agent-stream/chat-outline/geometry";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { CHAT_COLUMN_BASE_GUTTER } from "./gutters";
import type {
  ChatColumnRailCssPadding,
  ChatColumnRailPadding,
  ChatColumnRailSurfaceProps,
} from "./index";
import { ChatColumnRailProvider, usePaneChatOutline } from "./rail-state";

export type {
  ChatColumnRailCssPadding,
  ChatColumnRailPadding,
  ChatColumnRailSurfaceProps,
  ChatOutlineRailState,
} from "./index";
export {
  useChatColumnRailCssPadding,
  useChatColumnRailPadding,
  useChatOutlineRail,
} from "./rail-state";

export const CHAT_OUTLINE_SUPPORTED: boolean = true;

const BASE_SURFACE_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  flex: 1,
  minWidth: 0,
  minHeight: 0,
};

/**
 * The browser resolves the right gutter itself, so resizing a pane does not re-render the
 * column. `100%` is the column surface's containing block, which is as wide as the pane.
 */
function lanePadding(
  outlineInset: number,
  contentMaxWidth: number | undefined,
): ChatColumnRailCssPadding {
  const paddingLeft = CHAT_COLUMN_BASE_GUTTER + outlineInset;
  const paddingRight =
    contentMaxWidth === undefined
      ? CHAT_COLUMN_BASE_GUTTER
      : `clamp(${CHAT_COLUMN_BASE_GUTTER}px, calc(100% - ${paddingLeft + contentMaxWidth}px), ${paddingLeft}px)`;
  return { paddingLeft, paddingRight };
}

/**
 * Pane-level owner of the chat column rail on web.
 *
 * Measures the pane width once against `CHAT_OUTLINE_MIN_PANEL_WIDTH` (ignoring 0px
 * measurements from hidden retained tabs) and publishes the lane's padding to the
 * timeline, composer, track bar, and callouts.
 */
export function ChatColumnRailSurface({ serverId, children }: ChatColumnRailSurfaceProps) {
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const [isBelow, setIsBelow] = useState(true);

  useLayoutEffect(() => {
    const node = surfaceRef.current;
    if (!node) return;
    const update = (width: number) => {
      // Retained inactive tabs sit under `display: none` and report 0; ignore them.
      if (width <= 0) return;
      const next = width < CHAT_OUTLINE_MIN_PANEL_WIDTH;
      setIsBelow((current) => (current === next ? current : next));
    };
    update(node.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const width =
        entries[entries.length - 1]?.contentRect.width ?? node.getBoundingClientRect().width;
      update(width);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const { outline, contentMaxWidth } = usePaneChatOutline(serverId, !isBelow);
  const cssPadding = useMemo(
    () => (outline.inset > 0 ? lanePadding(outline.inset, contentMaxWidth) : undefined),
    [contentMaxWidth, outline.inset],
  );
  // For React Native views: inline, so it overrides each surface's own stylesheet padding. A copy,
  // because the marker is added to the object and DOM callers must not receive it. react-native-web
  // passes CSS lengths through, which DimensionValue cannot express.
  const padding = useMemo(
    () => cssPadding && inlineUnistylesStyle({ ...cssPadding } as ChatColumnRailPadding),
    [cssPadding],
  );

  return (
    <ChatColumnRailProvider outline={outline} padding={padding} cssPadding={cssPadding}>
      <div ref={surfaceRef} style={BASE_SURFACE_STYLE}>
        {children}
      </div>
    </ChatColumnRailProvider>
  );
}
