import { forwardRef, useCallback, useEffect, useMemo, useRef, type ReactNode } from "react";
import {
  Pressable,
  View,
  type NativeSyntheticEvent,
  type StyleProp,
  type TextInputKeyPressEventData,
  type TextInputProps,
  type ViewStyle,
} from "react-native";
import Search from "lucide-react-native/icons/search";
import X from "lucide-react-native/icons/x";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isWeb } from "@/constants/platform";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import type { EditingTextInputHandle } from "@/components/ui/text-input";
import { FormTextInput } from "@/components/ui/form-field";
import {
  FLOATING_CONTROL_CONTENT_SIZE,
  FLOATING_CONTROL_SIZE,
  floatingChrome,
} from "@/components/ui/floating-control";
import { iconButtonChromeGlyphSize } from "@/components/ui/icon-button-chrome";
import { isImeComposingKeyboardEvent } from "@/utils/keyboard-ime";

const ThemedSearch = withUnistyles(Search);
const ThemedX = withUnistyles(X);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
// The X is cut out of the clear disc: drawn in the floating field's own fill.
const floatingFillColorMapping = (theme: Theme) => ({
  color: floatingChrome(theme).backgroundColor,
});

/** The floating field's clear disc, and the X inside it at a 2pt line. */
const FLOATING_CLEAR_DISC_SIZE = 20;
const FLOATING_CLEAR_GLYPH_SIZE = ICON_SIZE.xs;
const FLOATING_CLEAR_GLYPH_STROKE = 2;

export interface SearchFieldProps {
  value: string;
  onChangeText: (value: string) => void;
  placeholder: string;
  /** Falls back to `placeholder`, which already names the field. */
  accessibilityLabel?: string;
  clearAccessibilityLabel: string;
  /** Fill the container, for a search that heads one list. Defaults to the filter rail's width. */
  fullWidth?: boolean;
  /** `sm` heads a list in tight chrome such as a sidebar pane. */
  size?: "sm" | "md";
  /**
   * `card` matches a compact `SettingsCard` row's height, corner radius, horizontal inset, and
   * leading glyph rail so a docked sheet search aligns with the cards above it. `floating` is a
   * floating control: its height and chrome, with the glyph where a floating button's sits.
   */
  variant?: "default" | "card" | "floating";
  /** `outlined` renders a `surface0` frame with a resting `borderAccent` border on `surface1` cards. */
  appearance?: "default" | "outlined";
  /** Escape empties the field. Off where Escape already closes the surface around it. */
  clearOnEscape?: boolean;
  autoFocus?: boolean;
  onSubmitEditing?: () => void;
  /** Tab index for the inline clear button on web. Defaults to -1 when clearOnEscape is enabled. */
  clearTabIndex?: -1 | 0;
  /** After the text and the clear button, such as a loading indicator. */
  trailing?: ReactNode;
  disabled?: boolean;
  frameStyle?: StyleProp<ViewStyle>;
  onClear?: () => void;
  onKeyPress?: TextInputProps["onKeyPress"];
  role?: TextInputProps["role"];
  "aria-activedescendant"?: string;
  "aria-controls"?: string;
  "aria-expanded"?: boolean;
  testID?: string;
  clearTestID?: string;
}

/**
 * The standalone search box that leads a screen's filter rail. Built on `FormTextInput` so search
 * and form inputs share one chrome, hover, focus-ring, and clear-affordance contract.
 */
export const SearchField = forwardRef<EditingTextInputHandle, SearchFieldProps>(
  function SearchField(
    {
      value,
      onChangeText,
      placeholder,
      accessibilityLabel,
      clearAccessibilityLabel,
      fullWidth = false,
      size = "md",
      variant = "default",
      appearance = "default",
      clearOnEscape = false,
      autoFocus,
      onSubmitEditing,
      clearTabIndex,
      trailing,
      disabled = false,
      frameStyle,
      onClear,
      onKeyPress,
      role,
      "aria-activedescendant": ariaActiveDescendant,
      "aria-controls": ariaControls,
      "aria-expanded": ariaExpanded,
      testID,
      clearTestID,
    },
    ref,
  ) {
    const inputRef = useRef<EditingTextInputHandle | null>(null);
    const setInputRef = useCallback(
      (handle: EditingTextInputHandle | null) => {
        inputRef.current = handle;
        if (typeof ref === "function") ref(handle);
        else if (ref) ref.current = handle;
      },
      [ref],
    );
    const handleClear = useCallback(() => {
      inputRef.current?.replaceText("");
      onChangeText("");
      onClear?.();
    }, [onChangeText, onClear]);
    const handleKeyPress = useCallback(
      (event: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
        if (clearOnEscape && event.nativeEvent.key === "Escape") {
          const native = event.nativeEvent as TextInputKeyPressEventData & {
            isComposing?: boolean;
            keyCode?: number;
          };
          if (!isImeComposingKeyboardEvent(native) && inputRef.current?.getText()) {
            event.preventDefault();
            event.stopPropagation();
            handleClear();
          }
        }
        onKeyPress?.(event);
      },
      [clearOnEscape, handleClear, onKeyPress],
    );
    // The input owns its text, so an owner emptying `value` has to empty it too.
    useEffect(() => {
      if (value === "" && inputRef.current?.getText()) inputRef.current.replaceText("");
    }, [value]);

    const isCompact = useIsCompactFormFactor();
    const card = variant === "card";
    const resolvedClearTabIndex = clearTabIndex ?? (isWeb && clearOnEscape ? -1 : undefined);
    const leading = useMemo(() => {
      if (variant === "floating") {
        return (
          <View style={styles.floatingLeadingSlot}>
            <ThemedSearch
              size={iconButtonChromeGlyphSize("floating", isCompact)}
              uniProps={mutedColorMapping}
            />
          </View>
        );
      }
      const icon = <ThemedSearch size={ICON_SIZE.sm} uniProps={mutedColorMapping} />;
      return variant === "card" ? <View style={styles.leadingSlot}>{icon}</View> : icon;
    }, [isCompact, variant]);
    const trailingContent = useMemo(() => {
      if (variant !== "floating") return trailing;
      return (
        <>
          {trailing}
          <FloatingClearSlot
            visible={value !== ""}
            onClear={handleClear}
            accessibilityLabel={clearAccessibilityLabel}
            testID={clearTestID}
          />
        </>
      );
    }, [clearAccessibilityLabel, clearTestID, handleClear, trailing, value, variant]);
    const fieldStyle = useMemo(
      () => [
        styles.field,
        fullWidth && styles.fieldFullWidth,
        card && styles.fieldCard,
        card && (isCompact ? styles.fieldCardCompact : styles.fieldCardWide),
        variant === "floating" && styles.fieldFloating,
        frameStyle,
      ],
      [card, frameStyle, fullWidth, isCompact, variant],
    );

    return (
      <FormTextInput
        ref={setInputRef}
        testID={testID}
        size={size}
        appearance={appearance}
        initialValue={value}
        onChangeText={onChangeText}
        onClear={onClear}
        placeholder={placeholder}
        accessibilityLabel={accessibilityLabel ?? placeholder}
        autoCapitalize="none"
        autoCorrect={false}
        editable={disabled ? false : undefined}
        returnKeyType="search"
        autoFocus={autoFocus}
        onSubmitEditing={onSubmitEditing}
        trailing={trailingContent}
        onKeyPress={clearOnEscape || onKeyPress ? handleKeyPress : undefined}
        role={role}
        aria-activedescendant={ariaActiveDescendant}
        aria-controls={ariaControls}
        aria-expanded={ariaExpanded}
        leading={leading}
        clearable={variant !== "floating"}
        clearTabIndex={resolvedClearTabIndex}
        clearAccessibilityLabel={clearAccessibilityLabel}
        clearTestID={clearTestID}
        frameStyle={fieldStyle}
      />
    );
  },
);

/**
 * The floating field's clear button: a filled disc at the field's end, its centre as far from the
 * end as the search glyph's is from the start. The slot keeps its room while the field is empty,
 * so the text never reflows when the disc appears.
 */
function FloatingClearSlot({
  visible,
  onClear,
  accessibilityLabel,
  testID,
}: {
  visible: boolean;
  onClear: () => void;
  accessibilityLabel: string;
  testID?: string;
}) {
  if (!visible) return <View style={styles.floatingTrailingSlot} />;
  return (
    <Pressable
      onPress={onClear}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      testID={testID}
      style={styles.floatingTrailingSlot}
    >
      <View style={styles.floatingClearDisc}>
        <ThemedX
          size={FLOATING_CLEAR_GLYPH_SIZE}
          strokeWidth={FLOATING_CLEAR_GLYPH_STROKE}
          absoluteStrokeWidth
          uniProps={floatingFillColorMapping}
        />
      </View>
    </Pressable>
  );
}

const SEARCH_FIELD_MAX_WIDTH = 420;

const styles = StyleSheet.create((theme) => ({
  field: {
    flex: 1,
    minWidth: 0,
    maxWidth: SEARCH_FIELD_MAX_WIDTH,
  },
  fieldCard: {
    // Matches a collapsed SettingsCard row: 44pt inner row height + 1px top/bottom border = 46pt.
    height: 46,
    minHeight: 46,
    paddingVertical: 0,
    borderRadius: theme.borderRadius.lg,
  },
  fieldCardCompact: {
    paddingHorizontal: theme.spacing[4],
  },
  fieldCardWide: {
    paddingHorizontal: theme.spacing[3],
  },
  // Drawn after the focus state, so the chrome stays the floating chrome's while typing: no focus
  // ring, and the hairline keeps its colour.
  fieldFloating: {
    ...floatingChrome(theme),
    outlineWidth: 0,
    // The text starts where it does beside a floating button's glyph.
    gap: theme.spacing[1.5],
    height: FLOATING_CONTROL_SIZE,
    minHeight: FLOATING_CONTROL_SIZE,
    paddingVertical: 0,
    paddingHorizontal: 0,
  },
  floatingLeadingSlot: {
    width: FLOATING_CONTROL_CONTENT_SIZE,
    height: FLOATING_CONTROL_CONTENT_SIZE,
    alignItems: "center",
    justifyContent: "center",
  },
  // Mirrors the leading slot, so the disc's centre sits half a control in from the field's end.
  floatingTrailingSlot: {
    width: FLOATING_CONTROL_CONTENT_SIZE,
    height: FLOATING_CONTROL_CONTENT_SIZE,
    alignItems: "center",
    justifyContent: "center",
  },
  floatingClearDisc: {
    width: FLOATING_CLEAR_DISC_SIZE,
    height: FLOATING_CLEAR_DISC_SIZE,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.foregroundMuted,
    alignItems: "center",
    justifyContent: "center",
  },
  leadingSlot: {
    width: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  fieldFullWidth: {
    maxWidth: "100%",
  },
}));
