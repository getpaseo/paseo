import { useCallback, useMemo, useState } from "react";
import { View, type LayoutChangeEvent } from "react-native";
import { CHAT_OUTLINE_MIN_PANEL_WIDTH } from "@/agent-stream/chat-outline/geometry";
import { readMeasuredWidth } from "@/hooks/use-container-width";
import { resolveChatColumnGutters } from "./gutters";
import type { ChatColumnRailSurfaceProps } from "./index";
import { ChatColumnRailProvider, usePaneChatOutline } from "./rail-state";

const SURFACE_STYLE = { flex: 1, minWidth: 0, minHeight: 0 } as const;

/**
 * Chat column rail for renderers without CSS `calc()`: it measures the pane and hands
 * the lane's gutters to the column as numbers.
 */
export function MeasuredChatColumnRailSurface({ serverId, children }: ChatColumnRailSurfaceProps) {
  const [paneWidth, setPaneWidth] = useState(0);
  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    const width = readMeasuredWidth(event);
    if (width !== null) setPaneWidth(width);
  }, []);
  const { outline, contentMaxWidth } = usePaneChatOutline(
    serverId,
    paneWidth >= CHAT_OUTLINE_MIN_PANEL_WIDTH,
  );

  const { paddingLeft, paddingRight } = resolveChatColumnGutters({
    outlineInset: outline.inset,
    contentMaxWidth,
    paneWidth,
  });
  const padding = useMemo(
    () => (outline.inset > 0 ? { paddingLeft, paddingRight } : undefined),
    [outline.inset, paddingLeft, paddingRight],
  );

  return (
    <ChatColumnRailProvider outline={outline} padding={padding}>
      <View style={SURFACE_STYLE} onLayout={handleLayout}>
        {children}
      </View>
    </ChatColumnRailProvider>
  );
}
