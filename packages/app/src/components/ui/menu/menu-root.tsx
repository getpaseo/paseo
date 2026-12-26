import {
  forwardRef,
  useCallback,
  useMemo,
  type PropsWithChildren,
  type ReactElement,
  type ReactNode,
  type Ref,
} from "react";
import {
  Pressable,
  type View,
  type GestureResponderEvent,
  type PressableProps,
  type PressableStateCallbackType,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import {
  MenuContextProvider,
  useMenuContext,
  useMenuState,
  type MenuCompactMode,
} from "./menu-context";
import { isWeb } from "@/constants/platform";

/**
 * Owns one menu's state. Wrap a trigger and a `MenuSurface` in it.
 *
 * The trigger is deliberately not part of this: what opens a menu is the only thing that
 * differs between a dropdown (press) and a context menu (long press or right click), and it is
 * the whole reason those two wrappers still exist.
 */
export function MenuRoot({
  open,
  defaultOpen,
  onOpenChange,
  compactMode,
  children,
}: PropsWithChildren<{
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  compactMode?: MenuCompactMode;
}>): ReactElement {
  const value = useMenuState({ open, defaultOpen, onOpenChange, compactMode });
  return <MenuContextProvider value={value}>{children}</MenuContextProvider>;
}

export interface MenuTriggerState {
  pressed: boolean;
  hovered: boolean;
  open: boolean;
}

type TriggerStyleProp = StyleProp<ViewStyle> | ((state: MenuTriggerState) => StyleProp<ViewStyle>);

export interface MenuTriggerProps extends Omit<PressableProps, "style" | "children"> {
  style?: TriggerStyleProp;
  children: ReactNode | ((state: MenuTriggerState) => ReactNode);
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (!ref) return;
  if (typeof ref === "function") {
    ref(value);
    return;
  }
  Object.assign(ref, { current: value });
}

export interface MenuTriggerBinding {
  /** Goes on the pressable the menu anchors to. Also sets `ref`. */
  ref: (node: View | null) => void;
  /** Calls the supplied press handler before toggling the menu. */
  onPress: NonNullable<PressableProps["onPress"]>;
  /** The menu is open. Report it as `expanded` in the pressable's accessibility state. */
  open: boolean;
  /** Spread on the pressable: the open state for assistive tech on the web. */
  webProps: { "aria-expanded": boolean } | null;
}

/**
 * The wiring behind `MenuTrigger`, for a trigger drawn by a control that owns its own press,
 * such as a `Pill`. The control keeps the menu's anchor and open state; only its look is its own.
 */
export function useMenuTrigger({
  ref,
  disabled = false,
  onPress,
}: {
  ref?: Ref<View>;
  disabled?: boolean;
  onPress?: PressableProps["onPress"];
} = {}): MenuTriggerBinding {
  const ctx = useMenuContext("MenuTrigger");
  const { triggerRef, open, setOpen } = ctx;
  const handleRef = useCallback(
    (node: View | null) => {
      assignRef(triggerRef, node);
      assignRef(ref, node);
    },
    [triggerRef, ref],
  );
  const handlePress = useCallback(
    (event: GestureResponderEvent) => {
      if (disabled) return;
      onPress?.(event);
      setOpen(!open);
    },
    [disabled, onPress, open, setOpen],
  );
  const webProps = useMemo(() => (isWeb ? ({ "aria-expanded": open } as const) : null), [open]);
  return { ref: handleRef, onPress: handlePress, open, webProps };
}

export const MenuTrigger = forwardRef<View, MenuTriggerProps>(function MenuTrigger(
  { children, disabled, style, accessibilityState, onPress, ...props },
  forwardedRef,
): ReactElement {
  const trigger = useMenuTrigger({ ref: forwardedRef, disabled: Boolean(disabled), onPress });
  const pressableStyle = useCallback(
    ({ pressed, hovered = false }: PressableStateCallbackType & { hovered?: boolean }) => {
      if (typeof style === "function") {
        return style({ pressed, hovered, open: trigger.open });
      }
      return style;
    },
    [style, trigger.open],
  );

  const renderChildren = useCallback(
    ({ pressed, hovered = false }: PressableStateCallbackType & { hovered?: boolean }) => {
      const state: MenuTriggerState = { pressed, hovered, open: trigger.open };
      return typeof children === "function" ? children(state) : children;
    },
    [children, trigger.open],
  );
  const resolvedAccessibilityState = useMemo(
    () => ({ ...accessibilityState, disabled: Boolean(disabled), expanded: trigger.open }),
    [accessibilityState, trigger.open, disabled],
  );

  return (
    <Pressable
      {...props}
      {...trigger.webProps}
      ref={trigger.ref}
      collapsable={false}
      disabled={disabled}
      accessibilityState={resolvedAccessibilityState}
      onPress={trigger.onPress}
      style={pressableStyle}
    >
      {renderChildren}
    </Pressable>
  );
});
