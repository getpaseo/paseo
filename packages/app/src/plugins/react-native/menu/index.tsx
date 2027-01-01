import { QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import type { PluginIcon } from "@getpaseo/plugin/client";
import { usePluginRuntimeContextBridge } from "@getpaseo/plugin/client/host";
import type { ContextMenuProps, DropdownMenuProps, MenuEntry } from "@getpaseo/plugin/client/ui";
import {
  cloneElement,
  isValidElement,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type Ref,
} from "react";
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
import { StyleSheet, withUnistyles } from "react-native-unistyles";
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
import {
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuSubTrigger,
  useMenuTrigger,
  type MenuPageDefinition,
} from "@/components/ui/menu";
import { isWeb } from "@/constants/platform";
import { ToastApiProvider, useToast as useAppToast } from "@/contexts/toast-api-context";
import { usePointerCapabilities } from "@/hooks/pointer-capabilities";
import type { Theme } from "@/styles/theme";
import { toErrorMessage } from "@/utils/error-messages";
import { PluginIconView } from "../../icons";
import { usePluginInstallationServerIdBridge } from "../../installation-provider";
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

type ContextBridge = (content: ReactNode) => ReactNode;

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

function usePluginMenuContextBridge(): ContextBridge {
  const queryClient = useQueryClient();
  const toast = useAppToast();
  const bridgePluginRuntime = usePluginRuntimeContextBridge();
  const bridgePluginServerId = usePluginInstallationServerIdBridge();

  return useCallback<ContextBridge>(
    (content) => (
      <QueryClientProvider client={queryClient}>
        <ToastApiProvider api={toast}>
          {bridgePluginServerId(bridgePluginRuntime(content))}
        </ToastApiProvider>
      </QueryClientProvider>
    ),
    [bridgePluginRuntime, bridgePluginServerId, queryClient, toast],
  );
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

  return (
    <MenuItem
      onSelect={handleSelect}
      leading={leading}
      destructive={tone === "danger"}
      selected={checked}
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
  bridgeContext: ContextBridge,
): MenuPageDefinition[] {
  const pages: MenuPageDefinition[] = [];
  for (const entry of entries) {
    if (entry.kind !== "menu") continue;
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
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);

  const itemsRef = useRef(items);
  itemsRef.current = items;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const toastRef = useRef(toast);
  toastRef.current = toast;

  const pendingOpenSnapshotRef = useRef<NormalizedMenuSnapshot | null>(null);
  const lastOpenSnapshotRef = useRef<NormalizedMenuSnapshot>(EMPTY_MENU_SNAPSHOT);
  const actionMapRef = useRef<ReadonlyMap<string, MenuActionHandler>>(EMPTY_MENU_SNAPSHOT.actions);

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    if (nextOpen) {
      if (disabledRef.current) return;
      const snapshot = safeEvaluateMenuBuilder(itemsRef.current);
      if (snapshot.entries.length === 0) return;
      pendingOpenSnapshotRef.current = snapshot;
      lastOpenSnapshotRef.current = snapshot;
      actionMapRef.current = snapshot.actions;
      setMounted(true);
      setOpen(true);
      return;
    }
    pendingOpenSnapshotRef.current = null;
    setOpen(false);
  }, []);

  const handleDismissed = useCallback(() => {
    lastOpenSnapshotRef.current = EMPTY_MENU_SNAPSHOT;
    setMounted(false);
  }, []);

  const dispatchAction = useCallback((actionKey: string) => {
    const action = actionMapRef.current.get(actionKey);
    if (!action) return;
    invokeMenuAction(action, (message) => toastRef.current.error(message));
  }, []);

  let snapshot: NormalizedMenuSnapshot;
  if (open) {
    snapshot = pendingOpenSnapshotRef.current ?? safeEvaluateMenuBuilder(itemsRef.current);
    lastOpenSnapshotRef.current = snapshot;
    actionMapRef.current = snapshot.actions;
  } else {
    snapshot = mounted ? lastOpenSnapshotRef.current : EMPTY_MENU_SNAPSHOT;
  }

  useLayoutEffect(() => {
    if (open) {
      pendingOpenSnapshotRef.current = null;
    }
  });

  useEffect(() => {
    if (open && (disabled || snapshot.entries.length === 0)) {
      setOpen(false);
    }
  }, [disabled, open, snapshot.entries.length]);

  useEffect(() => {
    return () => {
      actionMapRef.current = EMPTY_MENU_SNAPSHOT.actions;
    };
  }, []);

  return {
    open,
    mounted,
    snapshot,
    handleOpenChange,
    handleDismissed,
    dispatchAction,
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
  const bridgeContext = usePluginMenuContextBridge();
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

const ContextMenuTriggerSlot = memo(function ContextMenuTriggerSlot({
  disabled,
  children,
}: {
  disabled: boolean;
  children: ReactNode;
}) {
  const { finePointer } = usePointerCapabilities();
  return (
    <ContextMenuTrigger contextOnly={isWeb || finePointer} enabled={!disabled} disabled={disabled}>
      {children}
    </ContextMenuTrigger>
  );
});

function isPressableElement(
  node: ReactNode,
): node is ReactElement<PressableProps & { ref?: Ref<View> }> {
  return (
    isValidElement(node) &&
    (node.type === Pressable || node.type === TouchableOpacity || node.type === TouchableHighlight)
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
  const { open, mounted, snapshot, handleOpenChange, handleDismissed, dispatchAction } =
    usePluginMenuController({ items, disabled });

  return (
    <AppContextMenu
      open={open}
      onOpenChange={handleOpenChange}
      compactMode="sheet"
      enabledOnMobile={!disabled}
    >
      <ContextMenuTriggerSlot disabled={disabled}>{children}</ContextMenuTriggerSlot>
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
