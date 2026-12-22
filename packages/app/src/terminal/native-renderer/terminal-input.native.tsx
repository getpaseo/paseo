import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { Platform, StyleSheet } from "react-native";
import {
  hasActiveOverlay,
  registerFocusedTextInput,
  subscribeHardwareKeyboard,
  useKeyboardFocusSurface,
} from "@/keyboard";
import {
  PaseoTerminalInputView,
  type PaseoTerminalInputKeyEvent,
  type PaseoTerminalInputViewHandle,
} from "../../../modules/paseo-terminal/terminal-input-view";
import {
  resolveTerminalInputFocusRequest,
  TERMINAL_INPUT_HITBOX_SIZE,
  TERMINAL_INPUT_NATIVE_ID,
  type TerminalInputHandle,
  type TerminalInputProps,
} from "./terminal-input.types";
import { reportNativeUserActivity } from "@/hooks/native-user-activity";
import { createTerminalEditState, type TerminalInputEdit } from "./terminal-input-edits";
import {
  createNativeTerminalKeyEvent,
  resolveHardwareTerminalKey,
  resolveNativeTerminalKey,
} from "./terminal-key-events";

export {
  resolveTerminalInputFocusRequest,
  TERMINAL_INPUT_HITBOX_SIZE,
  TERMINAL_INPUT_NATIVE_ID,
  type TerminalInputFocusRequest,
  type TerminalInputHandle,
  type TerminalInputProps,
} from "./terminal-input.types";

export const TerminalInput = forwardRef<TerminalInputHandle, TerminalInputProps>(
  function TerminalInput(
    { isKeyboardVisible, onFocus, onEdit, onInput, onTerminalKey, style },
    ref,
  ) {
    const [edits] = useState(() => {
      if (Platform.OS !== "ios") return null;
      return createTerminalEditState();
    });
    const nativeRef = useRef<PaseoTerminalInputViewHandle>(null);
    const isFocusedRef = useRef(false);
    const releaseFocusedInputRef = useRef<(() => void) | null>(null);
    const [isFocused, setIsFocused] = useState(false);
    const onTerminalKeyRef = useRef(onTerminalKey);
    onTerminalKeyRef.current = onTerminalKey;
    const inputStyle = useMemo(() => [styles.input, style], [style]);

    useKeyboardFocusSurface("terminal", isFocused);

    const releaseFocusedTextInput = useCallback(() => {
      releaseFocusedInputRef.current?.();
      releaseFocusedInputRef.current = null;
    }, []);

    useEffect(() => releaseFocusedTextInput, [releaseFocusedTextInput]);

    const showNativeKeyboard = useCallback(() => {
      const input = nativeRef.current;
      if (!input) {
        return;
      }
      const focusRequest = resolveTerminalInputFocusRequest({
        isInputFocused: isFocusedRef.current,
        isKeyboardVisible,
      });
      if (focusRequest === "none") {
        return;
      }
      const initialFocus = Platform.OS === "ios" && focusRequest === "focus";
      if (initialFocus) {
        void input.focusInput();
        return;
      }
      void input.showKeyboard();
    }, [isKeyboardVisible]);

    const blurNativeInput = useCallback(() => {
      isFocusedRef.current = false;
      setIsFocused(false);
      releaseFocusedTextInput();
      void nativeRef.current?.blurInput();
    }, [releaseFocusedTextInput]);

    useEffect(() => {
      // Both native editors leave physical arrows to the window keyboard stream.
      return subscribeHardwareKeyboard((event) => {
        if (!isFocusedRef.current || event.phase !== "down" || event.isComposing) return;
        if (hasActiveOverlay()) return;
        const key = resolveHardwareTerminalKey(event);
        if (!key) return;
        onTerminalKeyRef.current?.(
          createNativeTerminalKeyEvent(key, {
            ctrl: event.ctrlKey,
            shift: event.shiftKey,
            alt: event.altKey,
            meta: event.metaKey,
          }),
        );
      });
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          showNativeKeyboard();
        },
        showKeyboard: () => {
          showNativeKeyboard();
        },
        blur: () => {
          blurNativeInput();
        },
      }),
      [blurNativeInput, showNativeKeyboard],
    );

    const handleFocusChange = useCallback(
      (focused: boolean) => {
        isFocusedRef.current = focused;
        setIsFocused(focused);
        if (focused) {
          if (!releaseFocusedInputRef.current) {
            releaseFocusedInputRef.current = registerFocusedTextInput();
          }
          onFocus?.();
        } else {
          releaseFocusedTextInput();
        }
      },
      [onFocus, releaseFocusedTextInput],
    );

    const handleEdit = useCallback(
      (edit: TerminalInputEdit) => {
        if (!edits) return;
        if (!isFocusedRef.current && edit.kind !== "reset") return;
        if (edit.kind !== "reset") reportNativeUserActivity();
        onEdit?.(edits, edit);
      },
      [edits, onEdit],
    );

    const handleTerminalInput = useCallback(
      (data: string) => {
        if (data.length > 0) {
          onInput?.(data);
        }
      },
      [onInput],
    );

    const handleNativeTerminalKey = useCallback(
      (event: PaseoTerminalInputKeyEvent) => {
        const key = resolveNativeTerminalKey(event.key);
        if (!key) return;
        onTerminalKey?.(createNativeTerminalKeyEvent(key, event));
      },
      [onTerminalKey],
    );

    return (
      <PaseoTerminalInputView
        ref={nativeRef}
        accessibilityLabel="Terminal input"
        accessible={true}
        nativeID={TERMINAL_INPUT_NATIVE_ID}
        onFocusChange={handleFocusChange}
        onTerminalEdit={handleEdit}
        onTerminalInput={handleTerminalInput}
        onTerminalKey={handleNativeTerminalKey}
        style={inputStyle}
        testID="terminal-native-input"
      />
    );
  },
);

const styles = StyleSheet.create({
  input: {
    backgroundColor: "transparent",
    height: TERMINAL_INPUT_HITBOX_SIZE,
    left: 0,
    opacity: 0.01,
    padding: 0,
    position: "absolute",
    top: 0,
    width: TERMINAL_INPUT_HITBOX_SIZE,
  },
});
