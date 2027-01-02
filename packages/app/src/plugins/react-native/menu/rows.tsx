import type { PluginIcon } from "@getpaseo/plugin/client";
import { memo, useCallback, useMemo, type ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { ContextMenuContent } from "@/components/ui/context-menu";
import type { DropdownMenuContent } from "@/components/ui/dropdown-menu";
import {
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuSubTrigger,
  type MenuPageDefinition,
} from "@/components/ui/menu";
import type { Theme } from "@/styles/theme";
import { PluginIconView } from "../../icons";
import {
  usePluginPortalContextBridge,
  type PluginPortalContextBridge,
} from "../portal-context-bridge";
import type { NormalizedMenuEntry, NormalizedMenuSnapshot } from "./normalize";

const ThemedPluginIconView = withUnistyles(PluginIconView);
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const destructiveIconMapping = (theme: Theme) => ({ color: theme.colors.destructive });

const MENU_MIN_WIDTH = 200;
const MENU_MAX_WIDTH = 320;
const MENU_MAX_HEIGHT = 440;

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

  // Always render MenuItem (varying only accessibilityRole) so toggling checked between undefined
  // and boolean updates ARIA semantics in place without remounting the row or dropping focus.
  return (
    <MenuItem
      onSelect={handleSelect}
      leading={leading}
      destructive={tone === "danger"}
      selected={checked}
      accessibilityRole={checked !== undefined ? "checkbox" : "menuitem"}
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

export function PluginMenuSurfaceBody({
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
