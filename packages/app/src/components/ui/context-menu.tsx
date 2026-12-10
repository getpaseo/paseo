import {
  Children,
  Fragment,
  isValidElement,
  useCallback,
  type ComponentProps,
  type PropsWithChildren,
  type ReactElement,
  type ReactNode,
  type Ref,
} from "react";
import {
  View,
  type GestureResponderEvent,
  type PressableStateCallbackType,
  type StyleProp,
  type ViewProps,
  type ViewStyle,
} from "react-native";
import { isNative, isWeb } from "@/constants/platform";
import { usePointerCapabilities } from "@/hooks/pointer-capabilities";
import {
  MenuHint,
  MenuItem,
  MenuLabel,
  MenuRoot,
  MenuSeparator,
  MenuSurface,
  useMenuContext,
  type MenuSurfaceProps,
  type MenuTriggerState,
} from "@/components/ui/menu";
import { PressHighlight } from "@/components/ui/press-highlight";
import type { PressHighlightProps } from "@/components/ui/press-highlight.types";

/**
 * A menu opened by a long press or a right click, anchored to the point of the gesture rather
 * than to a trigger box.
 *
 * Everything below the trigger is the shared menu engine — see `@/components/ui/menu` and
 * docs/menus.md. Only the way it opens is different from `dropdown-menu.tsx`.
 */

export { MenuItem as ContextMenuItem };
export { MenuLabel as ContextMenuLabel };
export { MenuSeparator as ContextMenuSeparator };
export { MenuHint as ContextMenuHint };
export type { ActionStatus } from "@/components/ui/menu";

function hasMobileDisabledTrigger(children: ReactNode): boolean {
  let disabled = false;
  Children.forEach(children, (child) => {
    if (
      disabled ||
      !isValidElement<{ children?: ReactNode; enabledOnMobile?: boolean; enabled?: boolean }>(child)
    ) {
      return;
    }
    if (child.type === ContextMenuTrigger) {
      if (child.props.enabledOnMobile === false || child.props.enabled === false) {
        disabled = true;
      }
      return;
    }
    if (typeof child.type === "string" || child.type === Fragment || child.type === View) {
      if (hasMobileDisabledTrigger(child.props.children)) {
        disabled = true;
      }
    }
  });
  return disabled;
}

function omitContextMenuContent(children: ReactNode): ReactNode {
  return Children.map(children, (child) => {
    if (!isValidElement<{ children?: ReactNode }>(child)) return child;
    if (child.type === ContextMenuContent) return null;
    if (child.type === Fragment) {
      return <Fragment key={child.key}>{omitContextMenuContent(child.props.children)}</Fragment>;
    }
    return child;
  });
}

/**
 * Context menus use the mobile menu convention by default: long press opens a bottom sheet on a
 * compact layout, while right click opens an anchored popover on a wide layout.
 */
export function ContextMenu({
  compactMode = "sheet",
  enabledOnMobile,
  open,
  children,
  ...props
}: ComponentProps<typeof MenuRoot> & { enabledOnMobile?: boolean }): ReactElement {
  const { finePointer } = usePointerCapabilities();
  const mobileDisabled = enabledOnMobile === false || hasMobileDisabledTrigger(children);
  const skipContent = !finePointer && mobileDisabled;
  return (
    <MenuRoot {...props} open={skipContent ? false : open} compactMode={compactMode}>
      {skipContent ? omitContextMenuContent(children) : children}
    </MenuRoot>
  );
}

export function ContextMenuContent(props: MenuSurfaceProps): ReactElement | null {
  return <MenuSurface {...props} />;
}

export function useContextMenu() {
  return useMenuContext("useContextMenu");
}

function isCallable(fn: unknown): fn is (...args: unknown[]) => void {
  return typeof fn === "function";
}

function coerceEventPoint(event: unknown): { pageX: number; pageY: number } | null {
  if (typeof event !== "object" || event === null) return null;

  const nativeEvent = Reflect.get(event, "nativeEvent");
  const source = typeof nativeEvent === "object" && nativeEvent !== null ? nativeEvent : event;
  const pageX = Reflect.get(source, "pageX");
  const pageY = Reflect.get(source, "pageY");
  if (typeof pageX === "number" && typeof pageY === "number") {
    return { pageX, pageY };
  }

  const clientX = Reflect.get(source, "clientX");
  const clientY = Reflect.get(source, "clientY");
  if (typeof clientX === "number" && typeof clientY === "number") {
    return { pageX: clientX, pageY: clientY };
  }
  return null;
}

function assignRef<T>(ref: Ref<T> | undefined, value: T): void {
  if (!ref) return;
  if (typeof ref === "function") {
    ref(value);
    return;
  }
  (ref as { current: T }).current = value;
}

type TriggerStyleProp = StyleProp<ViewStyle> | ((state: MenuTriggerState) => StyleProp<ViewStyle>);

export function ContextMenuTrigger({
  children,
  contextOnly = false,
  disabled,
  highlightStyle,
  style,
  enabled = true,
  enabledOnMobile = true,
  enabledOnWeb = true,
  longPressDelayMs,
  onContextMenu,
  triggerRef,
  ...props
}: PropsWithChildren<
  Omit<PressHighlightProps, "style"> & {
    style?: TriggerStyleProp;
    enabled?: boolean;
    enabledOnMobile?: boolean;
    enabledOnWeb?: boolean;
    longPressDelayMs?: number;
    onContextMenu?: (event: unknown) => void;
    triggerRef?: Ref<View | null>;
    contextOnly?: boolean;
  }
>): ReactElement {
  const ctx = useMenuContext("ContextMenuTrigger");

  const shouldEnableOnThisPlatform = enabled && (isWeb ? enabledOnWeb : enabledOnMobile);

  const openAtEvent = useCallback(
    (event: unknown) => {
      if (!shouldEnableOnThisPlatform || disabled) return;
      const point = coerceEventPoint(event);
      if (!point) return;

      ctx.setAnchorRect({
        x: point.pageX,
        y: point.pageY,
        width: 0,
        height: 0,
      });
      ctx.setOpen(true);
    },
    [ctx, disabled, shouldEnableOnThisPlatform],
  );

  const handleRef = useCallback(
    (node: View | null) => {
      assignRef(ctx.triggerRef, node);
      assignRef(triggerRef, node);
    },
    [ctx.triggerRef, triggerRef],
  );

  const propsOnLongPress = props.onLongPress;
  const handleNativeLongPress = useCallback(
    (event: GestureResponderEvent) => {
      openAtEvent(event);
      propsOnLongPress?.(event);
    },
    [propsOnLongPress, openAtEvent],
  );
  // The web menu opens on right-click, not long press. Any onLongPress makes react-native-web cancel
  // the click that ends a held press, and only a later press-in clears that, which Ctrl+click never
  // gets. So on web, pass the caller's onLongPress through and nothing else.
  const handleLongPress = isWeb ? propsOnLongPress : handleNativeLongPress;

  const handleContextMenu = useCallback(
    (event: unknown) => {
      // A trigger with no menu of its own leaves the browser's menu alone, e.g. copy and paste
      // in a field rendered inside it.
      if (isNative || !shouldEnableOnThisPlatform) return;
      if (typeof event === "object" && event !== null) {
        const preventDefault = Reflect.get(event, "preventDefault");
        const stopPropagation = Reflect.get(event, "stopPropagation");
        if (isCallable(preventDefault)) preventDefault.call(event);
        if (isCallable(stopPropagation)) stopPropagation.call(event);
      }
      onContextMenu?.(event);
      openAtEvent(event);
    },
    [onContextMenu, openAtEvent, shouldEnableOnThisPlatform],
  );

  const resolveDynamicStyle = useCallback(
    ({ pressed, hovered = false }: PressableStateCallbackType & { hovered?: boolean }) => {
      if (typeof style === "function") {
        return style({ pressed, hovered, open: ctx.open });
      }
      return style;
    },
    [style, ctx.open],
  );

  if (contextOnly) {
    const contextOnlyStyle =
      typeof style === "function"
        ? style({ pressed: false, hovered: false, open: ctx.open })
        : style;
    return (
      <View
        {...(props as ViewProps)}
        ref={handleRef}
        collapsable={false}
        // @ts-ignore - onContextMenu is web-only and not in RN types.
        onContextMenu={handleContextMenu}
        style={contextOnlyStyle}
      >
        {children}
      </View>
    );
  }

  return (
    <PressHighlight
      {...props}
      ref={handleRef}
      collapsable={false}
      disabled={disabled}
      delayLongPress={longPressDelayMs}
      onLongPress={handleLongPress}
      // @ts-ignore - onContextMenu is web-only and not in RN types.
      onContextMenu={handleContextMenu}
      style={typeof style === "function" ? resolveDynamicStyle : style}
      highlightStyle={highlightStyle}
    >
      {children}
    </PressHighlight>
  );
}
