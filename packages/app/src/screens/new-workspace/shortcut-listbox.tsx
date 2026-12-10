import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import { View, type LayoutChangeEvent } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { scrollActiveOptionIntoView } from "@/components/ui/scroll-active-option";
import { isWeb } from "@/constants/platform";
import { isImeComposingKeyboardEvent } from "@/utils/keyboard-ime";
import {
  resolveShortcutNavigationTarget,
  type OptionGeometry,
  type ShortcutNavigationKey,
} from "./shortcut-listbox-navigation";

export interface ShortcutListboxOption<Value extends string = string> {
  value: Value;
  disabled?: boolean;
}

export interface ShortcutListboxHandle {
  focusOption: (value?: string) => boolean;
}

interface FocusState {
  value: string;
  keyboard: boolean;
}

interface ShortcutListboxContextValue {
  idPrefix: string;
  selectedValue: string | null;
  tabStopValue: string | null;
  focusState: FocusState | null;
  onSelect: (value: string) => void;
  registerOptionNode: (value: string, node: unknown) => void;
  handleOptionFocus: (value: string) => void;
  handleOptionBlur: (value: string) => void;
}

const ShortcutListboxContext = createContext<ShortcutListboxContextValue | null>(null);

function useShortcutListboxContext(): ShortcutListboxContextValue {
  const ctx = useContext(ShortcutListboxContext);
  if (!ctx) {
    throw new Error("ShortcutOption must be rendered inside ShortcutListbox");
  }
  return ctx;
}

function optionDomId(idPrefix: string, value: string): string {
  return `${idPrefix}-${encodeURIComponent(value)}`;
}

function asHtmlElement(node: unknown): HTMLElement | null {
  return typeof HTMLElement !== "undefined" && node instanceof HTMLElement ? node : null;
}

function isNavigationKey(key: string): key is ShortcutNavigationKey {
  return (
    key === "ArrowRight" ||
    key === "ArrowLeft" ||
    key === "ArrowDown" ||
    key === "ArrowUp" ||
    key === "Home" ||
    key === "End"
  );
}

function collectOptionGeometries(
  enabledValues: readonly string[],
  nodes: ReadonlyMap<string, HTMLElement>,
): OptionGeometry[] {
  const geometries: OptionGeometry[] = [];
  for (const value of enabledValues) {
    const element = nodes.get(value);
    if (!element) continue;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) continue;
    geometries.push({
      value,
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
    });
  }
  return geometries;
}

interface ShortcutListboxProps<Value extends string> {
  label: string;
  options: readonly ShortcutListboxOption<Value>[];
  selectedValue: Value | null;
  onSelect: (value: Value) => void;
  onEscape?: () => boolean;
  onTab?: (direction: "forward" | "backward") => boolean;
  onLayout?: (event: LayoutChangeEvent) => void;
  scrollRef?: RefObject<unknown>;
  testID?: string;
  children: ReactNode;
}

function ShortcutListboxInner<Value extends string>(
  {
    label,
    options,
    selectedValue,
    onSelect,
    onEscape,
    onTab,
    onLayout,
    scrollRef,
    testID,
    children,
  }: ShortcutListboxProps<Value>,
  ref: React.ForwardedRef<ShortcutListboxHandle>,
) {
  const idPrefix = useId();
  const [listboxElement, setListboxElement] = useState<HTMLElement | null>(null);
  const optionNodesRef = useRef<Map<string, HTMLElement>>(new Map());
  const programmaticKeyboardFocusRef = useRef(false);
  const [focusState, setFocusState] = useState<FocusState | null>(null);

  const enabledValues = useMemo(() => {
    const values: Value[] = [];
    for (const option of options) {
      if (!option.disabled) values.push(option.value);
    }
    return values;
  }, [options]);

  const tabStopValue = useMemo<string | null>(() => {
    if (focusState && enabledValues.includes(focusState.value as Value)) {
      return focusState.value;
    }
    if (selectedValue !== null && enabledValues.includes(selectedValue)) {
      return selectedValue;
    }
    return enabledValues[0] ?? null;
  }, [enabledValues, focusState, selectedValue]);

  const enabledValuesRef = useRef<readonly string[]>(enabledValues);
  enabledValuesRef.current = enabledValues;
  const selectedValueRef = useRef<string | null>(selectedValue);
  selectedValueRef.current = selectedValue;
  const tabStopValueRef = useRef<string | null>(tabStopValue);
  tabStopValueRef.current = tabStopValue;
  const focusStateRef = useRef<FocusState | null>(focusState);
  focusStateRef.current = focusState;
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;
  const onTabRef = useRef(onTab);
  onTabRef.current = onTab;

  const setListboxRef = useCallback((node: View | null) => {
    const element = asHtmlElement(node);
    if (element) {
      element.setAttribute("role", "listbox");
      element.setAttribute("aria-orientation", "horizontal");
    }
    setListboxElement(element);
  }, []);

  const registerOptionNode = useCallback((value: string, node: unknown) => {
    const element = asHtmlElement(node);
    if (element) {
      optionNodesRef.current.set(value, element);
    } else {
      optionNodesRef.current.delete(value);
    }
  }, []);

  const focusOptionNode = useCallback(
    (value: string, keyboard: boolean): boolean => {
      const element = optionNodesRef.current.get(value);
      if (!element) return false;
      programmaticKeyboardFocusRef.current = keyboard;
      element.focus({ preventScroll: true });
      if (scrollRef) {
        scrollActiveOptionIntoView(scrollRef, optionDomId(idPrefix, value));
      }
      if (typeof element.scrollIntoView === "function") {
        element.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
      setFocusState({ value, keyboard });
      return true;
    },
    [idPrefix, scrollRef],
  );

  useImperativeHandle(
    ref,
    () => ({
      focusOption(value) {
        const target =
          value && enabledValuesRef.current.includes(value) ? value : tabStopValueRef.current;
        if (!target) return false;
        return focusOptionNode(target, true);
      },
    }),
    [focusOptionNode],
  );

  const handleOptionFocus = useCallback(
    (value: string) => {
      const element = optionNodesRef.current.get(value);
      const isKeyboard =
        programmaticKeyboardFocusRef.current || (element?.matches(":focus-visible") ?? false);
      programmaticKeyboardFocusRef.current = false;
      setFocusState({ value, keyboard: isKeyboard });
      if (isKeyboard && scrollRef) {
        scrollActiveOptionIntoView(scrollRef, optionDomId(idPrefix, value));
      }
    },
    [idPrefix, scrollRef],
  );

  const handleOptionBlur = useCallback((value: string) => {
    setFocusState((current) => (current?.value === value ? null : current));
  }, []);

  // If the currently focused option disappears (for example, host switch or list change),
  // move focus cleanly onto the fallback tab-stop option rather than dropping focus to body.
  useEffect(() => {
    if (!isWeb || !focusState) return;
    if (enabledValues.includes(focusState.value as Value)) return;
    if (tabStopValue) {
      focusOptionNode(tabStopValue, focusState.keyboard);
      return;
    }
    setFocusState(null);
  }, [enabledValues, focusOptionNode, focusState, tabStopValue]);

  useEffect(() => {
    if (!isWeb || !listboxElement) return;
    function handleKeyDown(event: KeyboardEvent) {
      if (event.ctrlKey || event.metaKey || event.altKey || isImeComposingKeyboardEvent(event)) {
        return;
      }
      if (event.key === "Escape") {
        if (onEscapeRef.current?.()) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }
      if (event.key === "Tab") {
        if (onTabRef.current?.(event.shiftKey ? "backward" : "forward")) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }
      const activeValue = focusStateRef.current?.value ?? tabStopValueRef.current;
      if (!activeValue) return;

      if (event.key === " " || event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        onSelectRef.current(activeValue as Value);
        return;
      }

      if (!isNavigationKey(event.key)) return;
      const geometries = collectOptionGeometries(enabledValuesRef.current, optionNodesRef.current);
      const target = resolveShortcutNavigationTarget({
        enabledValues: enabledValuesRef.current,
        currentValue: activeValue,
        key: event.key,
        geometries,
      });
      if (!target) return;

      event.preventDefault();
      event.stopPropagation();
      focusOptionNode(target, true);
      if (target !== selectedValueRef.current) {
        onSelectRef.current(target as Value);
      }
    }

    listboxElement.addEventListener("keydown", handleKeyDown);
    return () => listboxElement.removeEventListener("keydown", handleKeyDown);
  }, [focusOptionNode, listboxElement]);

  const handleSelectOption = useCallback(
    (value: string) => {
      onSelect(value as Value);
    },
    [onSelect],
  );

  const contextValue = useMemo<ShortcutListboxContextValue>(
    () => ({
      idPrefix,
      selectedValue,
      tabStopValue,
      focusState,
      onSelect: handleSelectOption,
      registerOptionNode,
      handleOptionFocus,
      handleOptionBlur,
    }),
    [
      focusState,
      handleOptionBlur,
      handleOptionFocus,
      handleSelectOption,
      idPrefix,
      registerOptionNode,
      selectedValue,
      tabStopValue,
    ],
  );

  return (
    <ShortcutListboxContext.Provider value={contextValue}>
      <View
        ref={setListboxRef}
        aria-label={label}
        aria-disabled={enabledValues.length === 0 ? true : undefined}
        onLayout={onLayout}
        style={styles.buttons}
        testID={testID}
      >
        {children}
      </View>
    </ShortcutListboxContext.Provider>
  );
}

export const ShortcutListbox = forwardRef(ShortcutListboxInner) as <Value extends string>(
  props: ShortcutListboxProps<Value> & { ref?: React.Ref<ShortcutListboxHandle> },
) => ReactElement;

export interface ShortcutOptionProps<Value extends string> {
  value: Value;
  disabled?: boolean;
  hint?: string;
  testID: string;
  icon?: ReactElement;
  children: string;
}

export function ShortcutOption<Value extends string>({
  value,
  disabled,
  hint,
  testID,
  icon,
  children,
}: ShortcutOptionProps<Value>) {
  const {
    idPrefix,
    selectedValue,
    tabStopValue,
    focusState,
    onSelect,
    registerOptionNode,
    handleOptionFocus,
    handleOptionBlur,
  } = useShortcutListboxContext();

  const selected = value === selectedValue;
  const isTabStop = !disabled && value === tabStopValue;
  let webTabIndex: 0 | -1 | undefined;
  if (isWeb) {
    webTabIndex = isTabStop ? 0 : -1;
  }
  const isKeyboardFocused = focusState?.value === value && focusState.keyboard;
  const domId = optionDomId(idPrefix, value);

  const setRef = useCallback(
    (node: View | null) => registerOptionNode(value, node),
    [registerOptionNode, value],
  );
  const handlePress = useCallback(() => onSelect(value), [onSelect, value]);
  const handleFocus = useCallback(() => handleOptionFocus(value), [handleOptionFocus, value]);
  const handleBlur = useCallback(() => handleOptionBlur(value), [handleOptionBlur, value]);

  const optionStyle = useMemo(
    () => [
      styles.button,
      selected ? styles.selectedButton : null,
      isKeyboardFocused && !selected ? styles.focusedUnselectedButton : null,
      isKeyboardFocused ? styles.focusedOutline : null,
    ],
    [isKeyboardFocused, selected],
  );

  return (
    <Button
      ref={setRef}
      size="sm"
      variant="outline"
      role={isWeb ? "option" : undefined}
      tabIndex={webTabIndex}
      id={isWeb ? domId : undefined}
      nativeID={domId}
      style={optionStyle}
      numberOfLines={1}
      accessibilityLabel={children}
      aria-selected={selected}
      accessibilityHint={hint}
      leftIcon={icon}
      disabled={disabled}
      onPress={handlePress}
      onFocus={isWeb ? handleFocus : undefined}
      onBlur={isWeb ? handleBlur : undefined}
      testID={testID}
    >
      {children}
    </Button>
  );
}

const styles = StyleSheet.create((theme) => ({
  // Small inset preserves room for the 2px focus outline inside fixed-height scroll viewports.
  buttons: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[2],
    padding: theme.spacing[0.5],
  },
  button: {
    maxWidth: "100%",
    outlineWidth: 0,
    outlineColor: "transparent",
  },
  selectedButton: {
    borderColor: theme.colors.accent,
    backgroundColor: theme.colors.surface3,
  },
  focusedUnselectedButton: {
    backgroundColor: theme.colors.surface2,
  },
  focusedOutline: {
    outlineWidth: 2,
    outlineStyle: "solid",
    outlineColor: theme.colors.accent,
    outlineOffset: 0,
  },
}));
