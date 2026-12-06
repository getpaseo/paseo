import { forwardRef, useCallback, useEffect, useMemo, useRef } from "react";
import {
  View,
  type NativeSyntheticEvent,
  type TextInputKeyPressEventData,
  type TextInputProps,
} from "react-native";
import Search from "lucide-react-native/icons/search";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import type { EditingTextInputHandle } from "@/components/ui/text-input";
import { FormTextInput } from "@/components/ui/form-field";

const ThemedSearch = withUnistyles(Search);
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
      clearOnEscape = false,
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
    }, [onChangeText]);
    const handleKeyPress = useCallback(
      (event: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
        if (event.nativeEvent.key === "Escape") handleClear();
      },
      [handleClear],
    );
    // The input owns its text, so an owner emptying `value` has to empty it too.
    useEffect(() => {
      if (value === "" && inputRef.current?.getText()) inputRef.current.replaceText("");
    }, [value]);

    const card = variant === "card";
    const leading = useMemo(() => {
      const icon = <ThemedSearch size={ICON_SIZE.sm} uniProps={mutedColorMapping} />;
      return card ? <View style={styles.leadingSlot}>{icon}</View> : icon;
    }, [card]);
    const fieldStyle = useMemo(
      () => [styles.field, fullWidth && styles.fieldFullWidth, card && styles.fieldCard],
      [card, fullWidth],
    );

    return (
      <FormTextInput
        ref={setInputRef}
        testID={testID}
        size={size}
        initialValue={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        accessibilityLabel={accessibilityLabel ?? placeholder}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="search"
        onKeyPress={clearOnEscape ? handleKeyPress : undefined}
        role={role}
        aria-activedescendant={ariaActiveDescendant}
        aria-controls={ariaControls}
        aria-expanded={ariaExpanded}
        leading={leading}
        clearable
        clearAccessibilityLabel={clearAccessibilityLabel}
        clearTestID={clearTestID}
        frameStyle={fieldStyle}
      />
    );
  },
);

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
    paddingHorizontal: { xs: theme.spacing[4], md: theme.spacing[3] },
    borderRadius: theme.borderRadius.lg,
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
