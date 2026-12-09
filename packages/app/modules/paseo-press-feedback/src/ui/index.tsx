import { useCallback, useRef, type RefObject } from "react";
import type { GestureResponderEvent } from "react-native";
import { commitsPressOnPointerDown } from "@/constants/touch-timing";
import { isNative } from "@/constants/platform";
import { useRevealsWithoutHover } from "@/hooks/hover-reveal";
import { isMousePress } from "@/keyboard";
import { useShellLayoutOptional } from "@/shell-layout/provider";
import { usePanelStore, type LeftSidebarPresentation } from "@/stores/panel-store";
import { acceptWorkspaceRowPress, acceptsWorkspaceRowPressDown } from "../accept";
import { RowFeedback, type RowFeedbackHandle } from "./feedback";

function resolveLeftSidebarPresentation(
  shellLayout: ReturnType<typeof useShellLayoutOptional>,
  fallback: LeftSidebarPresentation,
): LeftSidebarPresentation {
  if (!shellLayout) return fallback;
  if (shellLayout.leading.suspended) return "suspended";
  return shellLayout.leading.placement;
}

export function useWorkspaceRowPress({
  didLongPressRef,
  onPress,
  selected,
}: {
  didLongPressRef?: RefObject<boolean>;
  onPress(): void;
  selected: boolean;
}) {
  const feedback = useRef<RowFeedbackHandle>(null);
  const shellLayout = useShellLayoutOptional();
  const fallbackLeftSidebar = usePanelStore((state) => state.layout.leftSidebar);
  const leftSidebar = resolveLeftSidebarPresentation(shellLayout, fallbackLeftSidebar);
  const leftSidebarRef = useRef<LeftSidebarPresentation>(leftSidebar);
  leftSidebarRef.current = leftSidebar;
  const docked = leftSidebar === "dock";
  const touchFirst = useRevealsWithoutHover();
  // react-native-web holds press-in back 50ms unless told otherwise. A docked row that opens on
  // mouse-down cannot wait; a touch-first screen keeps the hold so a scroll start paints no fill.
  const delayPressIn = commitsPressOnPointerDown && docked && !touchFirst ? 0 : undefined;
  /** Opens the row when this press commits on press-down. Returns whether it did. */
  const handlePressIn = useCallback(
    (event: GestureResponderEvent): boolean => {
      const opensNow = acceptsWorkspaceRowPressDown({
        commitsOnPointerDown: commitsPressOnPointerDown,
        mouse: isMousePress(event),
        sidebar: leftSidebarRef.current,
      });
      if (opensNow) onPress();
      return opensNow;
    },
    [onPress],
  );
  const handlePress = useCallback(() => {
    const cancelled = didLongPressRef?.current ?? false;
    if (didLongPressRef) didLongPressRef.current = false;
    const panel = usePanelStore.getState();
    acceptWorkspaceRowPress({
      cancelled,
      native: isNative,
      selected,
      sidebar: leftSidebarRef.current,
      target: panel.mobilePanel.target,
      // Paint on the native UI thread before navigation occupies JS; never wait for paint.
      acknowledge: () => {
        void feedback.current?.acknowledge();
      },
      navigate: onPress,
    });
  }, [didLongPressRef, onPress, selected]);
  return {
    onPress: handlePress,
    onPressIn: handlePressIn,
    delayPressIn,
    feedback: <RowFeedback ref={feedback} selected={selected} />,
  };
}
