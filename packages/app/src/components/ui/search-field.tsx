import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import {
  Pressable,
  View,
  type NativeSyntheticEvent,
  type TextInputKeyPressEventData,
} from "react-native";
import { Search, X } from "lucide-react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import {
  EditingTextInput as TextInput,
  type EditingTextInputHandle,
} from "@/components/ui/text-input";
import { CONTROL_HEIGHTS } from "@/components/ui/control-geometry";

const ThemedSearch = withUnistyles(Search);
const ThemedX = withUnistyles(X);
const ThemedTextInput = withUnistyles(TextInput, (theme: Theme) => ({
  // Placeholders sit at foregroundMuted and no dimmer — see docs/design.md §14.
  placeholderTextColor: theme.colors.foregroundMuted,
  selectionColor: theme.colors.foreground,
}));

const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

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
   * leading glyph rail so a docked sheet search aligns with the cards above it.
   */
  variant?: "default" | "card";
  /** Escape empties the field. Off where Escape already closes the surface around it. */
  clearOnEscape?: boolean;
  /** Focuses the input when it mounts, for a field that heads a just-opened dialog. */
  autoFocus?: boolean;
  /** Fires when the keyboard's search key is pressed. */
  onSubmitEditing?: () => void;
  /** Extra key handling, e.g. moving through a result list with the arrow keys. */
  onKeyPress?: (event: NativeSyntheticEvent<TextInputKeyPressEventData>) => void;
  testID?: string;
  clearTestID?: string;
}

/**
 * The standalone search box that leads a screen's filter rail. Its chrome is
 * the host filter pill's, so the two sit on the same rail and read as one row
 * of controls; only the border colour moves on focus, which keeps the leading
 * icon from shifting. It owns its own clear affordance — a caller rendering its
 * own X has been handed the wrong component.
 */
export function SearchField({
  value,
  onChangeText,
  placeholder,
  accessibilityLabel,
  clearAccessibilityLabel,
  fullWidth = false,
  size = "md",
  variant = "default",
  clearOnEscape = false,
  autoFocus = false,
  onSubmitEditing,
  onKeyPress,
  testID,
  clearTestID,
}: SearchFieldProps): ReactElement {
  const [isFocused, setIsFocused] = useState(false);
  const inputRef = useRef<EditingTextInputHandle>(null);
  const handleFocus = useCallback(() => setIsFocused(true), []);
  const handleBlur = useCallback(() => setIsFocused(false), []);
  const handleClear = useCallback(() => {
    inputRef.current?.replaceText("");
    onChangeText("");
  }, [onChangeText]);
  const handleKeyPress = useCallback(
    (event: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
      onKeyPress?.(event);
      if (clearOnEscape && event.nativeEvent.key === "Escape") handleClear();
    },
    [clearOnEscape, handleClear, onKeyPress],
  );
  // The input owns its text, so an owner emptying `value` has to empty it too.
  useEffect(() => {
    if (value === "" && inputRef.current?.getText()) inputRef.current.replaceText("");
  }, [value]);
  const small = size === "sm";
  const card = variant === "card";
  const leadingIcon = <ThemedSearch size={ICON_SIZE.sm} uniProps={mutedColorMapping} />;

  return (
    <View
      testID={testID ? `${testID}-container` : undefined}
      style={[
        styles.field,
        small && styles.fieldSmall,
        card && styles.fieldCard,
        fullWidth && styles.fieldFullWidth,
        isFocused && styles.fieldFocused,
      ]}
    >
      {card ? <View style={styles.leadingSlot}>{leadingIcon}</View> : leadingIcon}
      <ThemedTextInput
        testID={testID}
        ref={inputRef}
        initialValue={value}
        autoFocus={autoFocus}
        onChangeText={onChangeText}
        onFocus={handleFocus}
        onBlur={handleBlur}
        placeholder={placeholder}
        accessibilityLabel={accessibilityLabel ?? placeholder}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="search"
        onSubmitEditing={onSubmitEditing}
        onKeyPress={clearOnEscape || onKeyPress ? handleKeyPress : undefined}
        style={[styles.input, small && styles.inputSmall]}
      />
      {value.length > 0 ? (
        <Pressable
          testID={clearTestID}
          onPress={handleClear}
          accessibilityRole="button"
          accessibilityLabel={clearAccessibilityLabel}
          hitSlop={8}
          style={card ? styles.clearSlot : undefined}
        >
          <ThemedX size={ICON_SIZE.sm} uniProps={mutedColorMapping} />
        </Pressable>
      ) : null}
    </View>
  );
}

const SEARCH_FIELD_MAX_WIDTH = 420;

const styles = StyleSheet.create((theme) => ({
  field: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flex: 1,
    minWidth: 0,
    maxWidth: SEARCH_FIELD_MAX_WIDTH,
    paddingVertical: theme.spacing[1.5],
    paddingHorizontal: theme.spacing[3],
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
  },
  fieldSmall: {
    height: CONTROL_HEIGHTS.sm,
    paddingVertical: 0,
    paddingHorizontal: theme.spacing[1.5],
  },
  fieldCard: {
    // Matches a collapsed SettingsCard row: 44pt inner row height + 1px top/bottom border = 46pt.
    height: 46,
    paddingVertical: 0,
    paddingHorizontal: { xs: theme.spacing[4], md: theme.spacing[3] },
    borderRadius: theme.borderRadius.lg,
  },
  leadingSlot: {
    width: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  clearSlot: {
    width: ICON_SIZE.sm,
    height: ICON_SIZE.sm,
    marginRight: -theme.spacing[1],
    alignItems: "center",
    justifyContent: "center",
  },
  fieldFullWidth: {
    maxWidth: "100%",
  },
  fieldFocused: {
    borderColor: theme.colors.borderAccent,
    backgroundColor: theme.colors.surface2,
  },
  input: {
    flex: 1,
    minWidth: 0,
    padding: 0,
    minHeight: 20,
    // The browser's focus ring would sit inside the field's own focus border.
    // `outlineWidth` is typed on ViewStyle since RN 0.81 and is a no-op on
    // native, so this needs neither a cast nor a platform branch.
    outlineWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  inputSmall: {
    fontSize: theme.fontSize.sm,
  },
}));
