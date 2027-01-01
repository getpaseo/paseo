import {
  Children,
  createContext,
  Fragment,
  isValidElement,
  useCallback,
  useContext,
  useMemo,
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
import { isWeb } from "@/constants/platform";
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
import { TouchHoldContext, useTouchHolds } from "@/components/ui/touch-hold";

/**
 * A menu opened by a long press or a right click, anchored to the point of the gesture rather
 * than to a trigger box.
 *
 * Everything below the trigger is the shared menu engine — see `@/components/ui/menu` and
 * docs/design.md §6. Only the way it opens is different from `dropdown-menu.tsx`.
 */

export { MenuItem as ContextMenuItem };
export { MenuLabel as ContextMenuLabel };
export { MenuSeparator as ContextMenuSeparator };
export { MenuHint as ContextMenuHint };
export type { ActionStatus } from "@/components/ui/menu";

const ContextMenuConfigContext = createContext<{
  enabledOnMobile: boolean;
  skipContent: boolean;
}>({
  enabledOnMobile: true,
  skipContent: false,
});

function hasMobileDisabledTrigger(children: ReactNode): boolean {
  let disabled = false;
  Children.forEach(children, (child) => {
    if (
      disabled ||
      !isValidElement<{ children?: ReactNode; enabledOnMobile?: boolean; enabled?: boolean }>(child)
    ) {
      return;
    }
    if (child.type === ContextMenuContent) {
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
  const resolvedEnabledOnMobile = enabledOnMobile ?? !hasMobileDisabledTrigger(children);
  const skipContent = !finePointer && !resolvedEnabledOnMobile;
  const config = useMemo(
    () => ({ enabledOnMobile: resolvedEnabledOnMobile, skipContent }),
    [resolvedEnabledOnMobile, skipContent],
  );
  return (
    <ContextMenuConfigContext.Provider value={config}>
      <MenuRoot {...props} open={skipContent ? false : open} compactMode={compactMode}>
        {children}
      </MenuRoot>
    </ContextMenuConfigContext.Provider>
  );
}

export function ContextMenuContent(props: MenuSurfaceProps): ReactElement | null {
  const { skipContent } = useContext(ContextMenuConfigContext);
  if (skipContent) return null;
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
  shouldOpen,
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
    /** Optional predicate run before suppressing the event and opening. Return false to veto. */
    shouldOpen?: () => boolean;
    triggerRef?: Ref<View | null>;
    contextOnly?: boolean;
  }
>): ReactElement {
  const ctx = useMenuContext("ContextMenuTrigger");
  const { finePointer } = usePointerCapabilities();
  const menuConfig = useContext(ContextMenuConfigContext);
  const touchHolds = useTouchHolds();

  const effectiveEnabledOnMobile = enabledOnMobile && menuConfig.enabledOnMobile;
  const shouldEnableOnThisPlatform =
    enabled && (finePointer ? enabledOnWeb : effectiveEnabledOnMobile);

  const openAtEvent = useCallback(
    (event: unknown, beforeOpen?: () => void) => {
      if (!shouldEnableOnThisPlatform || disabled) return;
      const point = coerceEventPoint(event);
      if (!point) return;
      if (shouldOpen && !shouldOpen()) return;
      if (!touchHolds.openMenu(() => ctx.setOpen(false))) return;

      beforeOpen?.();
      ctx.setAnchorRect({
        x: point.pageX,
        y: point.pageY,
        width: 0,
        height: 0,
      });
      ctx.setOpen(true);
    },
    [ctx, disabled, shouldEnableOnThisPlatform, shouldOpen, touchHolds],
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
  // Web (including touch browsers) and fine-pointer desktops (GPUI) open context menus on
  // right-click, not long press. On web, any onLongPress makes react-native-web suppress the
  // release click on a held press even when enabledOnMobile is false; on GPUI desktop, holding
  // left-click should stay click/drag-only.
  const handleLongPress = isWeb || finePointer ? propsOnLongPress : handleNativeLongPress;

  const handleContextMenu = useCallback(
    (event: unknown) => {
      // A trigger with no menu of its own leaves the browser's menu alone, e.g. copy and paste
      // in a field rendered inside it. Touch-first native platforms never fire this event, so
      // it only arrives from a mouse: the browser, or a desktop renderer such as GPUI.
      openAtEvent(event, () => {
        if (typeof event === "object" && event !== null) {
          const preventDefault = Reflect.get(event, "preventDefault");
          const stopPropagation = Reflect.get(event, "stopPropagation");
          if (isCallable(preventDefault)) preventDefault.call(event);
          if (isCallable(stopPropagation)) stopPropagation.call(event);
        }
        onContextMenu?.(event);
      });
    },
    [onContextMenu, openAtEvent],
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
      <TouchHoldContext.Provider value={touchHolds}>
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
      </TouchHoldContext.Provider>
    );
  }

  return (
    <TouchHoldContext.Provider value={touchHolds}>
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
    </TouchHoldContext.Provider>
  );
}
