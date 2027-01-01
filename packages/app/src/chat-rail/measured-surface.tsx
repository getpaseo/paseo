import { useMemo, useRef } from "react";
import { View } from "react-native";
import { CHAT_OUTLINE_MIN_PANEL_WIDTH } from "@/agent-stream/chat-outline/geometry";
import { useMeasuredWidth } from "@/hooks/use-measured-width";
import { resolveChatColumnGutters } from "./gutters";
import type { ChatColumnRailSurfaceProps } from "./index";
import { ChatColumnRailProvider, usePaneChatOutline } from "./rail-state";

const SURFACE_STYLE = { flex: 1, minWidth: 0, minHeight: 0 } as const;

/**
 * Chat column rail for renderers without CSS `calc()`: it measures the pane and hands
 * the lane's gutters to the column as numbers.
 */
export function MeasuredChatColumnRailSurface({ serverId, children }: ChatColumnRailSurfaceProps) {
  const surfaceRef = useRef<View>(null);
  const measured = useMeasuredWidth(surfaceRef);
  const outlineEligible = measured.useSelection(
    (width) => width !== null && width >= CHAT_OUTLINE_MIN_PANEL_WIDTH,
  );
  const { outline, contentMaxWidth } = usePaneChatOutline(serverId, outlineEligible);

  const paddingLeft = measured.useSelection(
    (width) =>
      resolveChatColumnGutters({
        outlineInset: outline.inset,
        contentMaxWidth,
        paneWidth: width ?? 0,
      }).paddingLeft,
  );
  const paddingRight = measured.useSelection(
    (width) =>
      resolveChatColumnGutters({
        outlineInset: outline.inset,
        contentMaxWidth,
        paneWidth: width ?? 0,
      }).paddingRight,
  );
  const padding = useMemo(
    () => (outline.inset > 0 ? { paddingLeft, paddingRight } : undefined),
    [outline.inset, paddingLeft, paddingRight],
  );

  return (
    <ChatColumnRailProvider outline={outline} padding={padding}>
      <View ref={surfaceRef} style={SURFACE_STYLE} onLayout={measured.onLayout}>
        {children}
      </View>
    </ChatColumnRailProvider>
  );
}
