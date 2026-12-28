import { useCallback, useMemo } from "react";
import type { View, ViewProps } from "react-native";
import type { RefObject } from "react";

/**
 * A press that starts in the view claims it, for a workspace pane or an agent embed. The capture
 * handler declines the responder, so the press still reaches what was pressed. Every press claims:
 * without a DOM there is no event target for `accepts` to judge.
 */
export function useClaimFocusProps(
  claim: () => void,
  _accepts?: (target: EventTarget | null) => boolean,
): Pick<ViewProps, "onStartShouldSetResponderCapture"> & { ref?: RefObject<View | null> } {
  const handleTouch = useCallback(() => {
    claim();
    return false;
  }, [claim]);
  return useMemo(() => ({ onStartShouldSetResponderCapture: handleTouch }), [handleTouch]);
}
