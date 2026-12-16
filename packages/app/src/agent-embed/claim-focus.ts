import { useCallback, useMemo } from "react";
import type { View, ViewProps } from "react-native";
import type { RefObject } from "react";

/**
 * Native: a touch that starts in the embed claims it, as a touch claims a workspace pane. The
 * capture handler declines the responder, so the touch still reaches what was pressed.
 */
export function useClaimFocusProps(
  claim: () => void,
): Pick<ViewProps, "onStartShouldSetResponderCapture"> & { ref?: RefObject<View | null> } {
  const handleTouch = useCallback(() => {
    claim();
    return false;
  }, [claim]);
  return useMemo(() => ({ onStartShouldSetResponderCapture: handleTouch }), [handleTouch]);
}
