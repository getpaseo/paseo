import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Pressable,
  StyleSheet as RNStyleSheet,
  Text,
  View,
  type GestureResponderEvent,
  type PressableStateCallbackType,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import Eye from "lucide-react-native/icons/eye";
import EyeOff from "lucide-react-native/icons/eye-off";
import X from "lucide-react-native/icons/x";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  EditingTextInput,
  type EditingTextInputHandle,
  type EditingTextInputProps,
} from "@/components/ui/text-input";
import {
  controlIconSize,
  createControlGeometry,
  resolveControlInteractionStyles,
  type ControlSize,
} from "@/components/ui/control-geometry";
import { useContainedControlSize } from "@/components/ui/control-size";
import type { Theme } from "@/styles/theme";

const FIELD_CHROME = { sm: "chromeSm", md: "chromeMd" } as const satisfies Record<
  ControlSize,
  string
>;
const FIELD_INLINE_ACTION = {
  sm: "inlineActionSm",
  md: "inlineActionMd",
} as const satisfies Record<ControlSize, string>;
const FIELD_TEXT = { sm: "inputSm", md: "inputMd" } as const satisfies Record<ControlSize, string>;
const DEFAULT_MULTILINE_LINES = 3;

const ThemedX = withUnistyles(X);
const ThemedEye = withUnistyles(Eye);
const ThemedEyeOff = withUnistyles(EyeOff);
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

export interface FieldProps {
  label: string;
  children: ReactNode;
  trailing?: ReactNode;
  hint?: string;
  error?: string | null;
  testID?: string;
  errorTestID?: string;
}

export function Field({
  label,
  children,
  trailing,
  hint,
  error,
  testID,
  errorTestID: errorTestIDProp,
}: FieldProps) {
  const hintTestID = useMemo(() => (testID ? `${testID}-hint` : undefined), [testID]);
  const errorTestID = useMemo(
    () => errorTestIDProp ?? (testID ? `${testID}-error` : undefined),
    [errorTestIDProp, testID],
  );
  const subtext = useMemo(() => {
    if (error) {
      return (
        <Text style={styles.errorText} testID={errorTestID}>
          {error}
        </Text>
      );
    }
    if (hint) {
      return (
        <Text style={styles.hintText} testID={hintTestID}>
          {hint}
        </Text>
      );
    }
    return null;
  }, [error, hint, errorTestID, hintTestID]);

  return (
    <View style={styles.container} testID={testID}>
      <View style={styles.header}>
        <Text style={styles.label}>{label}</Text>
        {trailing}
      </View>
      {children}
      {subtext}
    </View>
  );
}

export interface FormTextInputProps extends EditingTextInputProps {
  size?: ControlSize;
  /**
   * `default` draws the surface2 field frame; `outlined` draws a surface0 frame with a resting
   * `borderAccent` border for elevated cards (`surface1`); `flush` embeds seamlessly inside a card
   * without a nested border or outer focus ring.
   */
  appearance?: "default" | "outlined" | "flush";
  /** A glyph inside the field before the text, such as a search icon. */
  leading?: ReactNode;
  /** An element inside the field after the text (and after any built-in clear/reveal button). */
  trailing?: ReactNode;
  /** Render the input text in the theme's monospace font family. */
  monospace?: boolean;
  /** Show an inline clear button whenever the field contains text. */
  clearable?: boolean;
  clearAccessibilityLabel?: string;
  clearTestID?: string;
  clearTabIndex?: -1 | 0;
  onClear?: () => void;
  /**
   * Show an inline eye/eye-off visibility toggle for a `secureTextEntry` field.
   * Uses internal state by default, or `revealed` + `onRevealedChange` when controlled.
   */
  revealable?: boolean;
  revealed?: boolean;
  onRevealedChange?: (revealed: boolean) => void;
  revealAccessibilityLabel?: string;
  hideAccessibilityLabel?: string;
  revealTestID?: string;
  /**
   * Optional Unistyles-tracked frame style applied directly to the outer field container without
   * flattening. Prefer this (with `inputStyle`) over `style` when overriding theme-dependent colors.
   */
  frameStyle?: StyleProp<ViewStyle>;
  /**
   * Optional Unistyles-tracked text style applied directly to the inner editor without flattening.
   */
  inputStyle?: EditingTextInputProps["style"];
  /** The value is rejected; the border and focus ring turn to the danger color. */
  invalid?: boolean;
}

type FlatFormTextInputStyle = ViewStyle & TextStyle;

interface SplitFormTextInputStyle {
  chromeStyle?: ViewStyle;
  inputStyle?: TextStyle;
}

function splitFormTextInputStyle(style: EditingTextInputProps["style"]): SplitFormTextInputStyle {
  const flattened = RNStyleSheet.flatten(style) as FlatFormTextInputStyle | undefined;
  if (!flattened) {
    return {};
  }

  const {
    color,
    fontFamily,
    fontSize,
    fontStyle,
    fontVariant,
    fontWeight,
    includeFontPadding,
    letterSpacing,
    lineHeight,
    textAlign,
    textAlignVertical,
    textDecorationColor,
    textDecorationLine,
    textDecorationStyle,
    textShadowColor,
    textShadowOffset,
    textShadowRadius,
    textTransform,
    writingDirection,
    ...chromeStyle
  } = flattened;

  const inputStyle: TextStyle = {
    color,
    fontFamily,
    fontSize,
    fontStyle,
    fontVariant,
    fontWeight,
    includeFontPadding,
    letterSpacing,
    lineHeight,
    textAlign,
    textAlignVertical,
    textDecorationColor,
    textDecorationLine,
    textDecorationStyle,
    textShadowColor,
    textShadowOffset,
    textShadowRadius,
    textTransform,
    writingDirection,
  };

  return {
    chromeStyle: stripUnistylesMetadata(chromeStyle),
    inputStyle: stripUnistylesMetadata(inputStyle),
  };
}

function stripUnistylesMetadata<TStyle extends object>(style: TStyle): TStyle {
  const cleanStyle: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(style as Record<string, unknown>)) {
    if (key.startsWith("unistyles_") || value === undefined) {
      continue;
    }
    cleanStyle[key] = value;
  }
  return cleanStyle as TStyle;
}

interface InlineActionButtonProps {
  size: ControlSize;
  onPress: (event: GestureResponderEvent) => void;
  disabled: boolean;
  accessibilityLabel: string;
  tabIndex?: -1 | 0;
  testID?: string;
  children: ReactNode;
}

function InlineActionButton({
  size,
  onPress,
  disabled,
  accessibilityLabel,
  tabIndex,
  testID,
  children,
}: InlineActionButtonProps) {
  const buttonStyle = useCallback(
    ({ hovered = false, pressed }: PressableStateCallbackType & { hovered?: boolean }) => [
      formInputStyles.inlineAction,
      formInputStyles[FIELD_INLINE_ACTION[size]],
      !disabled && (hovered || pressed) ? formInputStyles.inlineActionHighlight : null,
    ],
    [disabled, size],
  );
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      tabIndex={tabIndex}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      style={buttonStyle}
      testID={testID}
    >
      {children}
    </Pressable>
  );
}

function resolveMultilineChromeStyle(
  appearance: "default" | "outlined" | "flush",
  size: ControlSize,
  lines: number,
) {
  if (appearance === "flush") {
    return formInputStyles.chromeFlushMultiline(lines);
  }
  return size === "sm"
    ? formInputStyles.chromeMultilineSm(lines)
    : formInputStyles.chromeMultilineMd(lines);
}

function resolveInteractionChromeStyle(options: {
  appearance: "default" | "outlined" | "flush";
  hovered: boolean;
  focused: boolean;
  disabled: boolean;
  invalid: boolean;
}) {
  if (options.appearance === "flush") {
    return [
      options.focused && !options.disabled ? formInputStyles.chromeFlushFocused : null,
      options.disabled ? formInputStyles.controlDisabled : null,
    ];
  }
  return [
    resolveControlInteractionStyles(
      options.appearance === "outlined"
        ? {
            controlRest: formInputStyles.controlRestOutlined,
            controlHover: formInputStyles.controlHoverOutlined,
            controlActive: formInputStyles.controlActive,
            controlDisabled: formInputStyles.controlDisabled,
          }
        : {
            controlRest: formInputStyles.controlRest,
            controlHover: formInputStyles.controlHover,
            controlActive: formInputStyles.controlActive,
            controlDisabled: formInputStyles.controlDisabled,
          },
      {
        hovered: options.hovered,
        focused: options.focused,
        disabled: options.disabled,
      },
    ),
    options.invalid ? formInputStyles.controlInvalid : null,
  ];
}

interface TrailingActionsProps {
  size: ControlSize;
  showClear: boolean;
  revealable: boolean;
  isRevealed: boolean;
  isDisabled: boolean;
  iconSize: number;
  clearAccessibilityLabel: string;
  clearTestID?: string;
  clearTabIndex?: -1 | 0;
  onClear: (event: GestureResponderEvent) => void;
  revealAccessibilityLabel: string;
  hideAccessibilityLabel: string;
  revealTestID?: string;
  onToggleReveal: (event: GestureResponderEvent) => void;
  trailing?: ReactNode;
}

function FormInputTrailingActions({
  size,
  showClear,
  revealable,
  isRevealed,
  isDisabled,
  iconSize,
  clearAccessibilityLabel,
  clearTestID,
  clearTabIndex,
  onClear,
  revealAccessibilityLabel,
  hideAccessibilityLabel,
  revealTestID,
  onToggleReveal,
  trailing,
}: TrailingActionsProps) {
  return (
    <>
      {showClear ? (
        <InlineActionButton
          size={size}
          onPress={onClear}
          disabled={isDisabled}
          tabIndex={clearTabIndex}
          accessibilityLabel={clearAccessibilityLabel}
          testID={clearTestID}
        >
          <ThemedX size={iconSize} uniProps={mutedIconMapping} />
        </InlineActionButton>
      ) : null}
      {revealable ? (
        <InlineActionButton
          size={size}
          onPress={onToggleReveal}
          disabled={isDisabled}
          accessibilityLabel={isRevealed ? hideAccessibilityLabel : revealAccessibilityLabel}
          testID={revealTestID}
        >
          {isRevealed ? (
            <ThemedEyeOff size={iconSize} uniProps={mutedIconMapping} />
          ) : (
            <ThemedEye size={iconSize} uniProps={mutedIconMapping} />
          )}
        </InlineActionButton>
      ) : null}
      {trailing}
    </>
  );
}

function resolveSecureTextEntry(
  revealable: boolean,
  secureTextEntry: boolean | undefined,
  isRevealed: boolean,
): boolean | undefined {
  if (!revealable) return secureTextEntry;
  return secureTextEntry !== false && !isRevealed;
}

function resolveAppearanceChromeStyle(appearance: "default" | "outlined" | "flush") {
  if (appearance === "outlined") return formInputStyles.chromeOutlined;
  if (appearance === "default") return formInputStyles.chromeDefault;
  return null;
}

function buildChromeStyle(options: {
  appearance: "default" | "outlined" | "flush";
  size: ControlSize;
  multiline: boolean;
  multilineLines: number;
  hovered: boolean;
  focused: boolean;
  disabled: boolean;
  invalid: boolean;
  override?: ViewStyle;
  frameStyle?: StyleProp<ViewStyle>;
}) {
  const { appearance, size, multiline, multilineLines, override, frameStyle } = options;
  const chromeSizeStyle =
    appearance === "flush" ? formInputStyles.chromeFlush : formInputStyles[FIELD_CHROME[size]];
  const chromeMultilineStyle = multiline
    ? resolveMultilineChromeStyle(appearance, size, multilineLines)
    : null;
  return [
    formInputStyles.chrome,
    resolveAppearanceChromeStyle(appearance),
    chromeSizeStyle,
    chromeMultilineStyle,
    multiline ? formInputStyles.chromeMultilineLayout : null,
    ...resolveInteractionChromeStyle(options),
    override,
    frameStyle,
  ];
}

export const FormTextInput = forwardRef<EditingTextInputHandle, FormTextInputProps>(
  function FormTextInput(
    {
      size: sizeProp,
      appearance = "default",
      leading,
      trailing,
      monospace = false,
      clearable = false,
      clearAccessibilityLabel = "Clear",
      clearTestID,
      clearTabIndex,
      onClear,
      revealable = false,
      revealed: revealedProp,
      onRevealedChange,
      revealAccessibilityLabel = "Show password",
      hideAccessibilityLabel = "Hide password",
      revealTestID,
      frameStyle,
      inputStyle: inputStyleProp,
      invalid = false,
      style,
      initialValue,
      resetKey,
      onChangeText,
      onFocus,
      onBlur,
      editable,
      secureTextEntry,
      multiline,
      numberOfLines,
      textAlignVertical,
      testID,
      ...props
    },
    ref,
  ) {
    const [focused, setFocused] = useState(false);
    const [hovered, setHovered] = useState(false);
    const [hasText, setHasText] = useState(() => (initialValue ?? "").length > 0);
    const [internalRevealed, setInternalRevealed] = useState(false);
    const inputRef = useRef<EditingTextInputHandle | null>(null);
    const previousResetKeyRef = useRef(resetKey);
    const initialValueRef = useRef(initialValue);
    initialValueRef.current = initialValue;

    const containedSize = useContainedControlSize();
    const size = sizeProp ?? containedSize ?? "md";
    const isDisabled = editable === false;
    const isRevealed = revealedProp ?? internalRevealed;
    const isMultiline = Boolean(multiline);
    const multilineLines = numberOfLines ?? DEFAULT_MULTILINE_LINES;

    useEffect(() => {
      if (resetKey === previousResetKeyRef.current) return;
      previousResetKeyRef.current = resetKey;
      setHasText((initialValueRef.current ?? "").length > 0);
      if (revealedProp === undefined) {
        setInternalRevealed(false);
      }
    }, [resetKey, revealedProp]);

    useImperativeHandle(
      ref,
      () => ({
        focus: () => inputRef.current?.focus(),
        blur: () => inputRef.current?.blur(),
        isFocused: () => inputRef.current?.isFocused() ?? false,
        getText: () => inputRef.current?.getText() ?? "",
        replaceText: (nextText, selection) => {
          setHasText(nextText.length > 0);
          inputRef.current?.replaceText(nextText, selection);
        },
        setSelection: (selection) => inputRef.current?.setSelection(selection),
        reset: () => {
          setHasText(false);
          inputRef.current?.reset();
        },
        getNativeRef: () => inputRef.current?.getNativeRef() ?? null,
      }),
      [],
    );

    const handleChangeText = useCallback(
      (nextText: string) => {
        setHasText(nextText.length > 0);
        onChangeText?.(nextText);
      },
      [onChangeText],
    );
    const handleFocus = useCallback<NonNullable<EditingTextInputProps["onFocus"]>>(
      (event) => {
        setFocused(true);
        onFocus?.(event);
      },
      [onFocus],
    );
    const handleBlur = useCallback<NonNullable<EditingTextInputProps["onBlur"]>>(
      (event) => {
        setFocused(false);
        onBlur?.(event);
      },
      [onBlur],
    );
    const handlePointerEnter = useCallback(() => setHovered(true), []);
    const handlePointerLeave = useCallback(() => setHovered(false), []);
    const handleFramePress = useCallback(() => {
      if (!isDisabled) inputRef.current?.focus();
    }, [isDisabled]);
    const handleClear = useCallback(
      (event: GestureResponderEvent) => {
        event.stopPropagation();
        inputRef.current?.replaceText("");
        setHasText(false);
        onChangeText?.("");
        onClear?.();
      },
      [onChangeText, onClear],
    );
    const handleToggleReveal = useCallback(
      (event: GestureResponderEvent) => {
        event.stopPropagation();
        const next = !isRevealed;
        if (revealedProp === undefined) {
          setInternalRevealed(next);
        }
        onRevealedChange?.(next);
      },
      [isRevealed, onRevealedChange, revealedProp],
    );

    const splitStyle = useMemo(() => splitFormTextInputStyle(style), [style]);
    const inputSizeStyle = formInputStyles[FIELD_TEXT[size]];
    const inputStyle = useMemo(
      () => [
        formInputStyles.input,
        inputSizeStyle,
        isMultiline ? formInputStyles.inputMultiline : null,
        monospace ? formInputStyles.inputMonospace : null,
        splitStyle.inputStyle,
        inputStyleProp,
      ],
      [inputSizeStyle, inputStyleProp, isMultiline, monospace, splitStyle.inputStyle],
    ) as EditingTextInputProps["style"];

    const chromeStyle = useMemo(
      () =>
        buildChromeStyle({
          appearance,
          size,
          multiline: isMultiline,
          multilineLines,
          hovered,
          focused,
          disabled: isDisabled,
          invalid,
          override: splitStyle.chromeStyle,
          frameStyle,
        }),
      [
        appearance,
        focused,
        frameStyle,
        hovered,
        invalid,
        isDisabled,
        isMultiline,
        multilineLines,
        size,
        splitStyle.chromeStyle,
      ],
    );

    return (
      <Pressable
        accessible={false}
        focusable={false}
        tabIndex={-1}
        disabled={isDisabled}
        onPress={handleFramePress}
        onPointerEnter={isDisabled ? undefined : handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        style={chromeStyle}
        testID={testID ? `${testID}-container` : undefined}
      >
        {leading}
        <EditingTextInput
          ref={inputRef}
          initialValue={initialValue}
          resetKey={resetKey}
          editable={editable}
          multiline={multiline}
          numberOfLines={numberOfLines}
          secureTextEntry={resolveSecureTextEntry(revealable, secureTextEntry, isRevealed)}
          textAlignVertical={textAlignVertical ?? (isMultiline ? "top" : undefined)}
          testID={testID}
          {...props}
          onChangeText={handleChangeText}
          onBlur={handleBlur}
          onFocus={handleFocus}
          style={inputStyle}
        />
        <FormInputTrailingActions
          size={size}
          showClear={clearable && hasText && !isDisabled}
          revealable={revealable}
          isRevealed={isRevealed}
          isDisabled={isDisabled}
          iconSize={controlIconSize[size]}
          clearAccessibilityLabel={clearAccessibilityLabel}
          clearTestID={clearTestID}
          clearTabIndex={clearTabIndex}
          onClear={handleClear}
          revealAccessibilityLabel={revealAccessibilityLabel}
          hideAccessibilityLabel={hideAccessibilityLabel}
          revealTestID={revealTestID}
          onToggleReveal={handleToggleReveal}
          trailing={trailing}
        />
      </Pressable>
    );
  },
);

const styles = StyleSheet.create((theme) => ({
  container: {
    gap: theme.spacing[2],
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
  },
  label: {
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
  },
  hintText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.4),
  },
  errorText: {
    color: theme.colors.palette.red[300],
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.4),
  },
}));

const formInputStyles = StyleSheet.create((theme) => {
  const geometry = createControlGeometry(theme);
  const borderWidth = theme.borderWidth[1];

  return {
    chrome: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[2],
    },
    chromeDefault: {
      backgroundColor: theme.colors.surface2,
    },
    chromeOutlined: {
      backgroundColor: theme.colors.surface0,
    },
    chromeFlush: {
      backgroundColor: "transparent",
      borderWidth: 0,
      borderRadius: theme.borderRadius.lg,
      paddingHorizontal: theme.spacing[4],
      paddingVertical: theme.spacing[3],
      outlineWidth: 0,
      outlineColor: "transparent",
    },
    chromeFlushFocused: {
      backgroundColor: theme.colors.surface2,
    },
    chromeFlushMultiline: (lines: number) => ({
      minHeight: geometry.fieldTextMd.lineHeight * lines + theme.spacing[3] * 2,
    }),
    chromeSm: {
      ...geometry.fieldControlSm,
    },
    chromeMd: {
      ...geometry.fieldControlMd,
    },
    chromeMultilineLayout: {
      alignItems: "stretch",
    },
    chromeMultilineSm: (lines: number) => ({
      paddingVertical: theme.spacing[2],
      minHeight: geometry.fieldTextSm.lineHeight * lines + theme.spacing[2] * 2 + borderWidth * 2,
    }),
    chromeMultilineMd: (lines: number) => ({
      paddingVertical: theme.spacing[3],
      minHeight: geometry.fieldTextMd.lineHeight * lines + theme.spacing[3] * 2 + borderWidth * 2,
    }),
    controlRest: {
      ...geometry.controlRest,
    },
    controlRestOutlined: {
      ...geometry.controlRest,
      borderColor: theme.colors.borderAccent,
    },
    controlHover: {
      ...geometry.controlHover,
    },
    controlHoverOutlined: {
      borderColor: theme.colors.borderFocus,
    },
    controlActive: {
      ...geometry.controlActive,
    },
    controlDisabled: {
      ...geometry.controlDisabled,
    },
    // Matches the inline error under the field (docs/design.md, Errors).
    controlInvalid: {
      borderColor: theme.colors.palette.red[300],
      outlineColor: theme.colors.palette.red[300],
    },
    inlineAction: {
      alignItems: "center",
      justifyContent: "center",
      flexShrink: 0,
      borderRadius: theme.borderRadius.md,
    },
    inlineActionHighlight: {
      backgroundColor: theme.colors.interactionHighlight,
    },
    inlineActionSm: {
      ...geometry.fieldInlineActionSm,
    },
    inlineActionMd: {
      ...geometry.fieldInlineActionMd,
    },
    input: {
      flex: 1,
      minWidth: 0,
      color: theme.colors.foreground,
      paddingHorizontal: 0,
      paddingVertical: 0,
      outlineColor: "transparent",
      outlineWidth: 0,
    },
    inputMultiline: {
      alignSelf: "stretch",
      textAlignVertical: "top",
    },
    inputMonospace: {
      fontFamily: theme.fontFamily.mono,
    },
    inputSm: {
      ...geometry.fieldTextSm,
    },
    inputMd: {
      ...geometry.fieldTextMd,
    },
  };
});
