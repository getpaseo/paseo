import { requireNativeView } from "expo";
import { forwardRef, useCallback, type Ref } from "react";
import { Platform, type ViewProps } from "react-native";
import type {
  PaseoTerminalInputEdit,
  PaseoTerminalInputKeyEvent,
  PaseoTerminalInputViewHandle,
  PaseoTerminalInputViewProps,
} from "./terminal-input-view";

export type {
  PaseoTerminalInputKeyEvent,
  PaseoTerminalInputViewHandle,
  PaseoTerminalInputViewProps,
};

interface NativePaseoTerminalInputViewProps extends ViewProps {
  ref?: Ref<PaseoTerminalInputViewHandle>;
  onTerminalEdit?: (event: { nativeEvent: PaseoTerminalInputEdit }) => void;
  onTerminalInput?: (event: { nativeEvent: { data: string } }) => void;
  onTerminalKey?: (event: { nativeEvent: PaseoTerminalInputKeyEvent }) => void;
  onFocusChange?: (event: { nativeEvent: { focused: boolean } }) => void;
}

const NativePaseoTerminalInputView = requireNativeView<NativePaseoTerminalInputViewProps>(
  "PaseoTerminal",
  "PaseoTerminalInputView",
);

export const PaseoTerminalInputView = forwardRef<
  PaseoTerminalInputViewHandle,
  PaseoTerminalInputViewProps
>(function PaseoTerminalInputView(
  { onTerminalEdit, onTerminalInput, onTerminalKey, onFocusChange, ...props },
  ref,
) {
  const handleEdit = useCallback(
    (event: { nativeEvent: PaseoTerminalInputEdit }) => onTerminalEdit?.(event.nativeEvent),
    [onTerminalEdit],
  );
  const handleTerminalInput = useCallback(
    (event: { nativeEvent: { data: string } }) => onTerminalInput?.(event.nativeEvent.data),
    [onTerminalInput],
  );
  const handleTerminalKey = useCallback(
    (event: { nativeEvent: PaseoTerminalInputKeyEvent }) => onTerminalKey?.(event.nativeEvent),
    [onTerminalKey],
  );
  const handleFocusChange = useCallback(
    (event: { nativeEvent: { focused: boolean } }) => onFocusChange?.(event.nativeEvent.focused),
    [onFocusChange],
  );

  const iosEvents = { onTerminalEdit: handleEdit };
  const androidEvents = { onTerminalInput: handleTerminalInput, onTerminalKey: handleTerminalKey };
  const events = Platform.OS === "ios" ? iosEvents : androidEvents;
  return (
    <NativePaseoTerminalInputView
      {...props}
      ref={ref}
      {...events}
      onFocusChange={handleFocusChange}
    />
  );
});
