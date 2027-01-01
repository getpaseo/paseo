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
  type View,
  type GestureResponderEvent,
  type PressableProps,
} from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import {
  ContextMenu as AppContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenu as AppDropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useMenuContext, useMenuTrigger } from "@/components/ui/menu";
import { isWeb } from "@/constants/platform";
import { useToast as useAppToast } from "@/contexts/toast-api-context";
import { usePointerCapabilities } from "@/hooks/pointer-capabilities";
import { toErrorMessage } from "@/utils/error-messages";
import {
  EMPTY_MENU_SNAPSHOT,
  safeEvaluateMenuBuilder,
  type MenuActionHandler,
  type NormalizedMenuSnapshot,
} from "./normalize";
import { PluginMenuSurfaceBody } from "./rows";

const NATIVE_LONG_PRESS_MS = 500;
const NOOP_DISPATCH = () => {};

interface OpenMenuSession {
  readonly actions: { current: ReadonlyMap<string, MenuActionHandler> };
  readonly initialItems: () => readonly MenuEntry[];
  readonly initialSnapshot: NormalizedMenuSnapshot;
  readonly dispatchAction: (actionKey: string) => void;
}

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
  const openedInEventRef = useRef(false);
  const latestOpenSnapshotRef = useRef<NormalizedMenuSnapshot>(EMPTY_MENU_SNAPSHOT);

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
    openedInEventRef.current = true;
    latestOpenSnapshotRef.current = snapshot;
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
        // ContextMenuTrigger calls shouldOpen (tryOpen) before setOpen(true) in the same gesture.
        if (openedInEventRef.current) {
          openedInEventRef.current = false;
          return;
        }
        tryOpen();
        openedInEventRef.current = false;
        return;
      }
      openedInEventRef.current = false;
      setClosingSnapshot(latestOpenSnapshotRef.current);
      setOpenSession(null);
    },
    [tryOpen],
  );

  const handleDismissed = useCallback(() => {
    setClosingSnapshot(null);
  }, []);

  let snapshot: NormalizedMenuSnapshot = EMPTY_MENU_SNAPSHOT;
  if (openSession) {
    if (openSession.initialItems === items) {
      snapshot = openSession.initialSnapshot;
    } else {
      snapshot = safeEvaluateMenuBuilder(items);
    }
  } else if (closingSnapshot) {
    snapshot = closingSnapshot;
  }

  const effectiveOpen = openSession !== null && !disabled && snapshot.entries.length > 0;
  if (openSession !== null && !effectiveOpen) {
    setClosingSnapshot(snapshot.entries.length > 0 ? snapshot : latestOpenSnapshotRef.current);
    setOpenSession(null);
  }
  const mounted = effectiveOpen || closingSnapshot !== null;

  useLayoutEffect(() => {
    if (openSession && effectiveOpen) {
      openSession.actions.current = snapshot.actions;
      latestOpenSnapshotRef.current = snapshot;
    } else if (!mounted) {
      latestOpenSnapshotRef.current = EMPTY_MENU_SNAPSHOT;
    }
  }, [effectiveOpen, mounted, openSession, snapshot]);

  return {
    open: effectiveOpen,
    mounted,
    snapshot,
    tryOpen,
    handleOpenChange,
    handleDismissed,
    dispatchAction: openSession?.dispatchAction ?? NOOP_DISPATCH,
  };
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
      ctx.setOpen(true);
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
  const { finePointer } = usePointerCapabilities();
  const trigger = (
    <ContextMenuTrigger contextOnly enabled={!disabled} disabled={disabled} shouldOpen={tryOpen}>
      {children}
    </ContextMenuTrigger>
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
