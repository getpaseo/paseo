import type { PluginIcon } from "@getpaseo/plugin/client";
import type { ContextMenuProps, DropdownMenuProps, MenuEntry } from "@getpaseo/plugin/client/ui";
import {
  cloneElement,
  isValidElement,
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type Ref,
} from "react";
// eslint-disable-next-line no-restricted-imports -- Matches raw Pressable/Touchable types injected into plugin bundles (Unistyles rewrites named imports).
import * as ReactNative from "react-native";
import {
  // oxlint-disable-next-line paseo/no-raw-pressable -- Inspects plugin-authored pressable children so DropdownMenu clones trigger props instead of nesting pressables.
  Pressable,
  // oxlint-disable-next-line paseo/no-raw-pressable -- Inspects plugin-authored pressable children so DropdownMenu clones trigger props instead of nesting pressables.
  TouchableHighlight,
  // oxlint-disable-next-line paseo/no-raw-pressable -- Inspects plugin-authored pressable children so DropdownMenu clones trigger props instead of nesting pressables.
  TouchableOpacity,
  View,
  type GestureResponderEvent,
  type PressableProps,
} from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { ContextMenu as AppContextMenu, ContextMenuContent } from "@/components/ui/context-menu";
import {
  DropdownMenu as AppDropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  MenuCheckboxItem,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuSubTrigger,
  useMenuContext,
  useMenuTrigger,
  type MenuPageDefinition,
} from "@/components/ui/menu";
import { isWeb } from "@/constants/platform";
import { useToast as useAppToast } from "@/contexts/toast-api-context";
import { usePointerCapabilities } from "@/hooks/pointer-capabilities";
import type { Theme } from "@/styles/theme";
import { toErrorMessage } from "@/utils/error-messages";
import { PluginIconView } from "../../icons";
import {
  usePluginPortalContextBridge,
  type PluginPortalContextBridge,
} from "../portal-context-bridge";
import {
  EMPTY_MENU_SNAPSHOT,
  safeEvaluateMenuBuilder,
  type MenuActionHandler,
  type NormalizedMenuEntry,
  type NormalizedMenuSnapshot,
} from "./normalize";

const ThemedPluginIconView = withUnistyles(PluginIconView);
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const destructiveIconMapping = (theme: Theme) => ({ color: theme.colors.destructive });

const MENU_MIN_WIDTH = 200;
const MENU_MAX_WIDTH = 320;
const MENU_MAX_HEIGHT = 440;
const NATIVE_LONG_PRESS_MS = 500;

interface OpenMenuSession {
  readonly actions: { current: ReadonlyMap<string, MenuActionHandler> };
  readonly initialItems: () => readonly MenuEntry[];
  readonly initialSnapshot: NormalizedMenuSnapshot;
  readonly dispatchAction: (actionKey: string) => void;
}

const NOOP_DISPATCH = () => {};

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    "then" in value &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function invokeMenuAction(action: MenuActionHandler, reportError: (message: string) => void): void {
  try {
    const result = action();
    if (isPromiseLike(result)) {
      void Promise.resolve(result).catch((error: unknown) => {
        reportError(toErrorMessage(error));
      });
    }
  } catch (error: unknown) {
    reportError(toErrorMessage(error));
  }
}

function coerceContextPoint(event: unknown): { pageX: number; pageY: number } | null {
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

const PluginMenuIcon = memo(function PluginMenuIcon({
  icon,
  tone,
}: {
  icon: PluginIcon;
  tone: "default" | "danger";
}) {
  return (
    <View
      style={styles.icon}
      pointerEvents="none"
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <ThemedPluginIconView
        icon={icon}
        size={16}
        uniProps={tone === "danger" ? destructiveIconMapping : mutedIconMapping}
      />
    </View>
  );
});

const PluginMenuItemRow = memo(function PluginMenuItemRow({
  actionKey,
  title,
  icon,
  tone,
  checked,
  disabled,
  dispatchAction,
}: {
  actionKey: string;
  title: string;
  icon?: PluginIcon;
  tone: "default" | "danger";
  checked?: boolean;
  disabled: boolean;
  dispatchAction: (actionKey: string) => void;
}) {
  const handleSelect = useCallback(() => {
    dispatchAction(actionKey);
  }, [actionKey, dispatchAction]);
  const leading = useMemo(
    () => (icon ? <PluginMenuIcon icon={icon} tone={tone} /> : null),
    [icon, tone],
  );

  if (checked !== undefined) {
    return (
      <MenuCheckboxItem
        checked={checked}
        onToggle={handleSelect}
        closeOnSelect
        leading={leading}
        destructive={tone === "danger"}
        disabled={disabled}
      >
        {title}
      </MenuCheckboxItem>
    );
  }

  return (
    <MenuItem
      onSelect={handleSelect}
      leading={leading}
      destructive={tone === "danger"}
      disabled={disabled}
    >
      {title}
    </MenuItem>
  );
});

const PluginMenuSubRow = memo(function PluginMenuSubRow({
  pageId,
  title,
  icon,
  disabled,
}: {
  pageId: string;
  title: string;
  icon?: PluginIcon;
  disabled: boolean;
}) {
  const leading = useMemo(
    () => (icon ? <PluginMenuIcon icon={icon} tone="default" /> : null),
    [icon],
  );

  return (
    <MenuSubTrigger id={pageId} leading={leading} disabled={disabled}>
      {title}
    </MenuSubTrigger>
  );
});

function renderMenuEntries(
  entries: readonly NormalizedMenuEntry[],
  dispatchAction: (actionKey: string) => void,
): ReactNode {
  return entries.map((entry) => {
    switch (entry.kind) {
      case "separator":
        return <MenuSeparator key={entry.id} />;
      case "label":
        return <MenuLabel key={entry.id}>{entry.title}</MenuLabel>;
      case "item":
        return (
          <PluginMenuItemRow
            key={entry.id}
            actionKey={entry.actionKey}
            title={entry.title}
            icon={entry.icon}
            tone={entry.tone}
            checked={entry.checked}
            disabled={entry.disabled}
            dispatchAction={dispatchAction}
          />
        );
      case "menu":
        return (
          <PluginMenuSubRow
            key={entry.id}
            pageId={entry.pageId}
            title={entry.title}
            icon={entry.icon}
            disabled={entry.disabled}
          />
        );
    }
  });
}

function collectMenuPages(
  entries: readonly NormalizedMenuEntry[],
  dispatchAction: (actionKey: string) => void,
  bridgeContext: PluginPortalContextBridge,
): MenuPageDefinition[] {
  const pages: MenuPageDefinition[] = [];
  for (const entry of entries) {
    // Omit disabled subtrees so MenuSurface prunes an already-open submenu when it becomes disabled.
    if (entry.kind !== "menu" || entry.disabled) continue;
    pages.push({
      id: entry.pageId,
      title: entry.title,
      scrollable: true,
      content: bridgeContext(renderMenuEntries(entry.items, dispatchAction)),
    });
    pages.push(...collectMenuPages(entry.items, dispatchAction, bridgeContext));
  }
  return pages;
}

function usePluginMenuController({
  items,
  disabled,
}: {
  items: () => readonly MenuEntry[];
  disabled: boolean;
}) {
  const toast = useAppToast();
  const [openSession, setOpenSession] = useState<OpenMenuSession | null>(null);
  const [closingSnapshot, setClosingSnapshot] = useState<NormalizedMenuSnapshot | null>(null);

  const itemsRef = useRef(items);
  itemsRef.current = items;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const toastRef = useRef(toast);
  toastRef.current = toast;

  const tryOpen = useCallback((): boolean => {
    if (disabledRef.current) return false;
    const currentItems = itemsRef.current;
    const snapshot = safeEvaluateMenuBuilder(currentItems);
    if (snapshot.entries.length === 0) return false;
    // Each open session owns its own action map so an iOS delayed selection (250ms teardown grace)
    // keeps its committed handler even if the trigger unmounts or reopens with different data.
    const actions = { current: snapshot.actions };
    const dispatchAction = (actionKey: string) => {
      const action = actions.current.get(actionKey);
      if (!action) return;
      invokeMenuAction(action, (message) => toastRef.current.error(message));
    };
    setOpenSession({
      actions,
      initialItems: currentItems,
      initialSnapshot: snapshot,
      dispatchAction,
    });
    setClosingSnapshot(snapshot);
    return true;
  }, []);

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen) {
        tryOpen();
        return;
      }
      setOpenSession(null);
    },
    [tryOpen],
  );

  const handleDismissed = useCallback(() => {
    setClosingSnapshot(null);
  }, []);

  let snapshot: NormalizedMenuSnapshot;
  if (openSession) {
    snapshot =
      openSession.initialItems === items
        ? openSession.initialSnapshot
        : safeEvaluateMenuBuilder(items);
  } else {
    snapshot = closingSnapshot ?? EMPTY_MENU_SNAPSHOT;
  }

  const effectiveOpen = openSession !== null && !disabled && snapshot.entries.length > 0;
  if (openSession !== null && !effectiveOpen) {
    setOpenSession(null);
  }

  useLayoutEffect(() => {
    if (openSession && effectiveOpen) {
      openSession.actions.current = snapshot.actions;
    }
  }, [effectiveOpen, openSession, snapshot.actions]);

  return {
    open: effectiveOpen,
    mounted: effectiveOpen || closingSnapshot !== null,
    snapshot,
    tryOpen,
    handleOpenChange,
    handleDismissed,
    dispatchAction: openSession?.dispatchAction ?? NOOP_DISPATCH,
  };
}

function PluginMenuSurfaceBody({
  snapshot,
  dispatchAction,
  title,
  onDismissed,
  Surface,
}: {
  snapshot: NormalizedMenuSnapshot;
  dispatchAction: (actionKey: string) => void;
  title?: string;
  onDismissed: () => void;
  Surface: typeof ContextMenuContent | typeof DropdownMenuContent;
}) {
  const bridgeContext = usePluginPortalContextBridge();
  const sheetTitle = title?.trim() || undefined;
  const pages = useMemo(
    () => collectMenuPages(snapshot.entries, dispatchAction, bridgeContext),
    [bridgeContext, dispatchAction, snapshot.entries],
  );
  const rootContent = useMemo(
    () => bridgeContext(renderMenuEntries(snapshot.entries, dispatchAction)),
    [bridgeContext, dispatchAction, snapshot.entries],
  );

  return (
    <Surface
      align="start"
      minWidth={MENU_MIN_WIDTH}
      maxWidth={MENU_MAX_WIDTH}
      maxHeight={MENU_MAX_HEIGHT}
      scrollable
      sheetTitle={sheetTitle}
      pages={pages}
      onDismissed={onDismissed}
    >
      {rootContent}
    </Surface>
  );
}

/**
 * On touch native (iOS/Android), inner pressables (such as a sidebar row's own `Pressable`) win
 * React Native's JS responder over an outer `PressHighlight`. A native `Gesture.LongPress`
 * recognizes holds above inner pressables and cancels their touch-up so holding opens the menu
 * without navigating, while short taps and sibling buttons keep working normally.
 */
function NativeLongPressTrigger({
  disabled,
  tryOpen,
  children,
}: {
  disabled: boolean;
  tryOpen: () => boolean;
  children: ReactElement;
}) {
  const ctx = useMenuContext("ContextMenu");
  const openAt = useCallback(
    (x: number, y: number) => {
      if (disabled) return;
      if (!tryOpen()) return;
      ctx.setAnchorRect({ x, y, width: 0, height: 0 });
    },
    [ctx, disabled, tryOpen],
  );
  const gesture = useMemo(
    () =>
      Gesture.LongPress()
        .enabled(!disabled)
        .minDuration(NATIVE_LONG_PRESS_MS)
        .runOnJS(true)
        .onStart((event) => {
          openAt(event.absoluteX, event.absoluteY);
        }),
    [disabled, openAt],
  );

  return <GestureDetector gesture={gesture}>{children}</GestureDetector>;
}

const ContextMenuTriggerSlot = memo(function ContextMenuTriggerSlot({
  disabled,
  tryOpen,
  children,
}: {
  disabled: boolean;
  tryOpen: () => boolean;
  children: ReactNode;
}) {
  const ctx = useMenuContext("ContextMenu");
  const { finePointer } = usePointerCapabilities();

  const handleRef = useCallback(
    (node: View | null) => {
      Object.assign(ctx.triggerRef, { current: node });
    },
    [ctx.triggerRef],
  );

  const handleContextMenu = useCallback(
    (event: unknown) => {
      if (disabled) return;
      const point = coerceContextPoint(event);
      if (!point) return;
      // Evaluate items before preventing default so empty or throwing menus leave the browser's
      // native context menu (such as Copy/Paste) intact.
      if (!tryOpen()) return;
      if (typeof event === "object" && event !== null) {
        const preventDefault = Reflect.get(event, "preventDefault");
        const stopPropagation = Reflect.get(event, "stopPropagation");
        if (typeof preventDefault === "function") preventDefault.call(event);
        if (typeof stopPropagation === "function") stopPropagation.call(event);
      }
      ctx.setAnchorRect({ x: point.pageX, y: point.pageY, width: 0, height: 0 });
    },
    [ctx, disabled, tryOpen],
  );

  const trigger = (
    <View
      ref={handleRef}
      collapsable={false}
      // @ts-ignore - onContextMenu is supported on web and desktop GPUI, not in RN base ViewProps.
      onContextMenu={handleContextMenu}
    >
      {children}
    </View>
  );
  if (isWeb || finePointer) {
    return trigger;
  }
  return (
    <NativeLongPressTrigger disabled={disabled} tryOpen={tryOpen}>
      {trigger}
    </NativeLongPressTrigger>
  );
});

function isPressableElement(
  node: ReactNode,
): node is ReactElement<PressableProps & { ref?: Ref<View> }> {
  if (!isValidElement(node)) return false;
  // Plugins receive raw React Native components via namespace import in evaluate.ts, while Babel's
  // react-native-unistyles plugin rewrites named imports inside packages/app/src. Match both so
  // plugin-authored Pressable triggers clone directly instead of nesting a second button.
  return (
    node.type === ReactNative.Pressable ||
    node.type === ReactNative.TouchableOpacity ||
    node.type === ReactNative.TouchableHighlight ||
    node.type === Pressable ||
    node.type === TouchableOpacity ||
    node.type === TouchableHighlight
  );
}

function stopPressPropagation(event: GestureResponderEvent): void {
  event?.stopPropagation?.();
}

function ClonePressableTrigger({
  child,
  disabled,
}: {
  child: ReactElement<PressableProps & { ref?: Ref<View> }>;
  disabled: boolean;
}) {
  const childDisabled = Boolean(child.props.disabled);
  const effectiveDisabled = disabled || childDisabled;
  const childOnPress = child.props.onPress;
  const handlePress = useCallback(
    (event: GestureResponderEvent) => {
      event?.stopPropagation?.();
      childOnPress?.(event);
    },
    [childOnPress],
  );
  const trigger = useMenuTrigger({
    ref: child.props.ref,
    disabled: effectiveDisabled,
    onPress: handlePress,
  });
  const accessibilityState = useMemo(
    () => ({
      ...child.props.accessibilityState,
      disabled: effectiveDisabled,
      expanded: trigger.open,
    }),
    [child.props.accessibilityState, effectiveDisabled, trigger.open],
  );

  return cloneElement(child, {
    ...trigger.webProps,
    ref: trigger.ref,
    disabled: effectiveDisabled,
    onPress: trigger.onPress,
    accessibilityState,
  });
}

const DropdownMenuTriggerSlot = memo(function DropdownMenuTriggerSlot({
  disabled,
  title,
  children,
}: {
  disabled: boolean;
  title?: string;
  children: ReactNode;
}) {
  if (isPressableElement(children)) {
    return <ClonePressableTrigger child={children} disabled={disabled} />;
  }
  return (
    <DropdownMenuTrigger
      disabled={disabled}
      onPress={stopPressPropagation}
      accessibilityRole="button"
      accessibilityLabel={title}
    >
      {children}
    </DropdownMenuTrigger>
  );
});

export function ContextMenu({ title, items, disabled = false, children }: ContextMenuProps) {
  const { open, mounted, snapshot, tryOpen, handleOpenChange, handleDismissed, dispatchAction } =
    usePluginMenuController({ items, disabled });

  return (
    <AppContextMenu
      open={open}
      onOpenChange={handleOpenChange}
      compactMode="sheet"
      enabledOnMobile={!disabled}
    >
      <ContextMenuTriggerSlot disabled={disabled} tryOpen={tryOpen}>
        {children}
      </ContextMenuTriggerSlot>
      {mounted ? (
        <PluginMenuSurfaceBody
          snapshot={snapshot}
          dispatchAction={dispatchAction}
          title={title}
          onDismissed={handleDismissed}
          Surface={ContextMenuContent}
        />
      ) : null}
    </AppContextMenu>
  );
}

export function DropdownMenu({ title, items, disabled = false, children }: DropdownMenuProps) {
  const { open, mounted, snapshot, handleOpenChange, handleDismissed, dispatchAction } =
    usePluginMenuController({ items, disabled });

  return (
    <AppDropdownMenu open={open} onOpenChange={handleOpenChange} compactMode="sheet">
      <DropdownMenuTriggerSlot disabled={disabled} title={title?.trim() || undefined}>
        {children}
      </DropdownMenuTriggerSlot>
      {mounted ? (
        <PluginMenuSurfaceBody
          snapshot={snapshot}
          dispatchAction={dispatchAction}
          title={title}
          onDismissed={handleDismissed}
          Surface={DropdownMenuContent}
        />
      ) : null}
    </AppDropdownMenu>
  );
}

const styles = StyleSheet.create({
  icon: {
    width: 16,
    height: 16,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    overflow: "hidden",
  },
});
