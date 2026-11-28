import {
  forwardRef,
  useCallback,
  useMemo,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  Pressable,
  View,
  type NativeSyntheticEvent,
  type PressableProps,
  type PressableStateCallbackType,
  type TargetedEvent,
  type ViewStyle,
  type StyleProp,
} from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { ChevronDown } from "lucide-react-native";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";

const ThemedChevronDown = withUnistyles(ChevronDown);

const chevronColorMapping = (theme: Theme) => ({
  color: theme.colors.foregroundMuted,
});

interface TriggerState {
  pressed: boolean;
  hovered: boolean;
  focused: boolean;
}

type TriggerStyleProp = StyleProp<ViewStyle> | ((state: TriggerState) => StyleProp<ViewStyle>);

interface ComboboxTriggerProps extends Omit<PressableProps, "style" | "children" | "onPress"> {
  style?: TriggerStyleProp;
  children?: ReactNode;
  chevron?: ReactNode | null;
  tooltip?: ReactNode;
  onPress?: () => void;
  /** Track taps in the view's current bounds when the iOS keyboard translates its container. */
  nativeTap?: boolean;
  // Fill the Pressable's width and use the standard sidebar-row gap, so the
  // trigger reads as a full-width row: the label expands and the chevron pins to
  // the trailing edge. Default (false) keeps the content-width pill used by the
  // composer triggers.
  block?: boolean;
}

export const ComboboxTrigger = forwardRef<View, ComboboxTriggerProps>(function ComboboxTrigger(
  {
    children,
    chevron,
    tooltip,
    style,
    block = false,
    nativeTap,
    onPress,
    onFocus,
    onBlur,
    ...props
  },
  ref,
): ReactElement {
  const [focused, setFocused] = useState(false);
  const pressableStyle = useCallback(
    ({ pressed, hovered = false }: PressableStateCallbackType & { hovered?: boolean }) => {
      if (typeof style === "function") {
        return style({ pressed, hovered, focused });
      }
      return style;
    },
    [focused, style],
  );
  const handleFocus = useCallback(
    (event: NativeSyntheticEvent<TargetedEvent>) => {
      setFocused(true);
      onFocus?.(event);
    },
    [onFocus],
  );
  const handleBlur = useCallback(
    (event: NativeSyntheticEvent<TargetedEvent>) => {
      setFocused(false);
      onBlur?.(event);
    },
    [onBlur],
  );

  const rowStyle = useMemo(() => [styles.row, block && styles.rowBlock], [block]);
  const tapGesture = useMemo(
    () =>
      Gesture.Tap()
        .enabled(Boolean(nativeTap) && !props.disabled)
        .maxDistance(8)
        .runOnJS(true)
        .onEnd((_event, success) => {
          if (success) onPress?.();
        }),
    [nativeTap, onPress, props.disabled],
  );

  const button = (
    <Pressable
      ref={ref}
      collapsable={false}
      style={pressableStyle}
      onFocus={handleFocus}
      onBlur={handleBlur}
      {...props}
      onPress={nativeTap ? undefined : onPress}
      onAccessibilityTap={nativeTap && !props.disabled ? onPress : props.onAccessibilityTap}
    >
      <View style={rowStyle}>
        {children}
        {chevron !== null &&
          (chevron ?? (
            <View style={styles.chevronContainer}>
              <ThemedChevronDown size={ICON_SIZE.sm} uniProps={chevronColorMapping} />
            </View>
          ))}
      </View>
    </Pressable>
  );

  if (nativeTap) return <GestureDetector gesture={tapGesture}>{button}</GestureDetector>;
  if (!tooltip) return button;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent side="top" align="center" offset={8}>
        {tooltip}
      </TooltipContent>
    </Tooltip>
  );
});

const styles = StyleSheet.create((theme) => ({
  row: {
    minWidth: 0,
    maxWidth: "100%",
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  rowBlock: {
    flexGrow: 1,
    gap: theme.spacing[2],
  },
  chevronContainer: {
    flexShrink: 0,
    transform: [{ translateY: 1 }],
  },
}));
