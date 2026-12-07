import { useCallback, useRef, type RefObject } from "react";
import type { GestureResponderEvent } from "react-native";
import { commitsPressOnPointerDown } from "@/constants/touch-timing";
import { isNative } from "@/constants/platform";
import { useRevealsWithoutHover } from "@/hooks/hover-reveal";
import { isMousePress } from "@/keyboard";
import { usePanelStore } from "@/stores/panel-store";
import { acceptWorkspaceRowPress, acceptsWorkspaceRowPressDown } from "../accept";
import { RowFeedback, type RowFeedbackHandle } from "./feedback";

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
  const docked = usePanelStore((state) => state.layout.leftSidebar === "dock");
  const touchFirst = useRevealsWithoutHover();
  // react-native-web holds press-in back 50ms unless told otherwise. A docked row that opens on
  // mouse-down cannot wait; a touch-first screen keeps the hold so a scroll start paints no fill.
  const delayPressIn = commitsPressOnPointerDown && docked && !touchFirst ? 0 : undefined;
  // Set when this press already opened the row on press-down, so its release does not open it again.
  const openedOnPressDown = useRef(false);
  const handlePressIn = useCallback(
    (event: GestureResponderEvent) => {
      const panel = usePanelStore.getState();
      openedOnPressDown.current = acceptsWorkspaceRowPressDown({
        commitsOnPointerDown: commitsPressOnPointerDown,
        mouse: isMousePress(event),
        sidebar: panel.layout.leftSidebar,
      });
      if (openedOnPressDown.current) onPress();
    },
    [onPress],
  );
  const handlePress = useCallback(() => {
    const cancelled = didLongPressRef?.current ?? false;
    if (didLongPressRef) didLongPressRef.current = false;
    if (openedOnPressDown.current) {
      openedOnPressDown.current = false;
      return;
    }
    const panel = usePanelStore.getState();
    acceptWorkspaceRowPress({
      cancelled,
      native: isNative,
      selected,
      sidebar: panel.layout.leftSidebar,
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
