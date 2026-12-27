import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import Check from "lucide-react-native/icons/check";
import Plus from "lucide-react-native/icons/plus";
import Server from "lucide-react-native/icons/server";
import Settings from "lucide-react-native/icons/settings";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { HostStatusDot } from "@/components/host-status-dot";
import {
  Combobox,
  ComboboxTrailingAction,
  useComboboxOptionRowAccessibilityProps,
  type ComboboxProps,
} from "@/components/ui/combobox";
import {
  iconButtonChromeGlyphSize,
  iconButtonChromeHang,
  mutedIconColorMapping,
} from "@/components/ui/icon-button-chrome";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isIOS } from "@/constants/platform";
import { useLocalDaemonServerId } from "@/hooks/use-is-local-daemon";
import { defaultHostAppearance, resolveHostIcon, type HostAppearance } from "@/hosts/appearance";
import { HostConnectionLine, HostIconGlyph, HostLatencyLabel } from "@/hosts/host-icon";
import {
  getHostRuntimeStore,
  useHostRuntimeConnectionStatus,
  useHosts,
} from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { orderHostsLocalFirst } from "@/types/host-connection";
import {
  ADD_HOST_OPTION_ID,
  ALL_HOSTS_OPTION_ID,
  ENABLE_BUILT_IN_DAEMON_OPTION_ID,
  getHostPickerLabel,
} from "./host-picker-constants";

export {
  ADD_HOST_OPTION_ID,
  ALL_HOSTS_OPTION_ID,
  ENABLE_BUILT_IN_DAEMON_OPTION_ID,
  getHostPickerLabel,
};

const SEARCHABLE_THRESHOLD = 10;
const DEFAULT_DESKTOP_MIN_WIDTH = 328;
const LEADING_RAIL_SIZE = isIOS ? ICON_SIZE.lg : 16;
const HOST_ROW_ICON_SIZE = isIOS ? ICON_SIZE.md : 14;
type RenderHostOption = NonNullable<ComboboxProps["renderOption"]>;

const ThemedCheck = withUnistyles(Check);
const ThemedPlus = withUnistyles(Plus);
const ThemedServer = withUnistyles(Server);
const ThemedSettings = withUnistyles(Settings);
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
// The cog hangs by how far its frame reaches past the glyph, so the glyph ends on the rows'
// trailing rail and the frame does not grow the row.
const MANAGE_HOSTS_HANG = iconButtonChromeHang("large");

export interface HostPickerHost {
  serverId: string;
  label: string;
}

export interface HostPickerOptionProps {
  serverId: string;
  label: string;
  appearance: HostAppearance;
  selected?: boolean;
  active: boolean;
  onPress: () => void;
  testID?: string;
}

export function HostPickerOption({
  serverId,
  label,
  appearance,
  selected,
  active,
  onPress,
  testID,
}: HostPickerOptionProps): ReactElement {
  const status = useHostRuntimeConnectionStatus(serverId);
  const detectedMachineKind = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.machineKind ?? null,
  );
  const resolvedIcon = resolveHostIcon({ appearance, detectedMachineKind });
  const [hovered, setHovered] = useState(false);
  const handlePointerEnter = useCallback(() => setHovered(true), []);
  const handlePointerLeave = useCallback(() => setHovered(false), []);
  const isOffline = status === "offline" || status === "error";
  const rowAccessibility = useComboboxOptionRowAccessibilityProps(selected);

  return (
    <View
      style={styles.rowEnvelope}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
    >
      <PressHighlight
        {...rowAccessibility}
        testID={testID}
        onPress={onPress}
        highlightStyle={styles.rowHighlighted}
        style={[styles.hostRow, (hovered || active) && styles.rowHighlighted]}
        accessibilityRole={rowAccessibility ? undefined : "button"}
        accessibilityLabel={label}
      >
        <View style={styles.leadingRailSlot}>
          <HostStatusDot serverId={serverId} />
        </View>
        <View style={styles.hostBody}>
          <View style={styles.hostHeaderRow}>
            <HostIconGlyph
              icon={resolvedIcon}
              color={appearance.color}
              size={HOST_ROW_ICON_SIZE}
              style={styles.hostGlyph}
            />
            <Text style={[styles.hostName, isOffline && styles.hostNameMuted]} numberOfLines={1}>
              {label}
            </Text>
          </View>
          <HostConnectionLine serverId={serverId} />
        </View>
        <View style={styles.hostTrailing}>
          <HostLatencyLabel serverId={serverId} />
          {selected ? <ThemedCheck size={ICON_SIZE.sm} uniProps={mutedIconMapping} /> : null}
        </View>
      </PressHighlight>
    </View>
  );
}

function AllHostsOption({
  active,
  selected,
  onPress,
  testID,
}: {
  active: boolean;
  selected?: boolean;
  onPress: () => void;
  testID?: string;
}): ReactElement {
  const { t } = useTranslation();
  const [hovered, setHovered] = useState(false);
  const handlePointerEnter = useCallback(() => setHovered(true), []);
  const handlePointerLeave = useCallback(() => setHovered(false), []);
  const label = t("sidebar.display.hostFilter.all");
  const rowAccessibility = useComboboxOptionRowAccessibilityProps(selected);

  return (
    <View
      style={styles.rowEnvelope}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
    >
      <PressHighlight
        {...rowAccessibility}
        testID={testID}
        onPress={onPress}
        highlightStyle={styles.rowHighlighted}
        style={[styles.actionRow, (hovered || active) && styles.rowHighlighted]}
        accessibilityRole={rowAccessibility ? undefined : "button"}
        accessibilityLabel={label}
      >
        <View style={styles.leadingRailSlot}>
          <ThemedServer size={LEADING_RAIL_SIZE} uniProps={mutedIconMapping} />
        </View>
        <Text style={styles.actionLabel} numberOfLines={1}>
          {label}
        </Text>
        {selected ? <ThemedCheck size={ICON_SIZE.sm} uniProps={mutedIconMapping} /> : null}
      </PressHighlight>
    </View>
  );
}

function ManageHostsButton({ onPress }: { onPress: () => void }): ReactElement {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();

  return (
    <ComboboxTrailingAction style={styles.manageHostsSlot}>
      <ToolbarButton
        testID="host-picker-manage-hosts"
        label={t("settings.manageHosts")}
        onPress={onPress}
        size="large"
        compact={isCompact}
        tooltipSide="top"
        style={styles.manageHostsButton}
      >
        <ThemedSettings
          size={iconButtonChromeGlyphSize("large", isCompact)}
          uniProps={mutedIconColorMapping}
        />
      </ToolbarButton>
    </ComboboxTrailingAction>
  );
}

function ActionOptionRow({
  kind,
  active,
  showDivider,
  onPress,
  testID,
  trailingAction,
}: {
  kind: "add" | "enableBuiltInDaemon";
  active: boolean;
  showDivider: boolean;
  onPress: () => void;
  testID?: string;
  /** A second button at the end of the row, outside the row's own pressable and hover. */
  trailingAction?: ReactNode;
}): ReactElement {
  const { t } = useTranslation();
  const [hovered, setHovered] = useState(false);
  const handlePointerEnter = useCallback(() => setHovered(true), []);
  const handlePointerLeave = useCallback(() => setHovered(false), []);
  const label = kind === "add" ? t("settings.addHost") : t("settings.enableBuiltInDaemon");
  const rowAccessibility = useComboboxOptionRowAccessibilityProps(false);

  return (
    <View>
      {showDivider ? <View style={styles.actionSectionDivider} /> : null}
      <View style={styles.actionLine}>
        <View
          style={styles.actionLineMain}
          onPointerEnter={handlePointerEnter}
          onPointerLeave={handlePointerLeave}
        >
          <PressHighlight
            {...rowAccessibility}
            testID={testID}
            onPress={onPress}
            highlightStyle={styles.rowHighlighted}
            style={[styles.actionRow, (hovered || active) && styles.rowHighlighted]}
            accessibilityRole={rowAccessibility ? undefined : "button"}
            accessibilityLabel={label}
          >
            <View style={styles.leadingRailSlot}>
              {kind === "add" ? (
                <ThemedPlus size={LEADING_RAIL_SIZE} uniProps={mutedIconMapping} />
              ) : (
                <ThemedServer size={LEADING_RAIL_SIZE} uniProps={mutedIconMapping} />
              )}
            </View>
            <Text style={styles.actionLabel} numberOfLines={1}>
              {label}
            </Text>
          </PressHighlight>
        </View>
        {trailingAction}
      </View>
    </View>
  );
}

export interface HostPickerProps {
  hosts: readonly HostPickerHost[];
  value: string;
  onSelect: (id: string) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  anchorRef: React.RefObject<View | null>;
  restoreFocusRef?: ComboboxProps["restoreFocusRef"];
  includeAllHost?: boolean;
  includeAddHost?: boolean;
  onAddHost?: () => void;
  /** Adds a cog to the Add host row that closes the picker and calls this. */
  onManageHosts?: () => void;
  includeEnableBuiltInDaemon?: boolean;
  onEnableBuiltInDaemon?: () => void;
  showActiveConnection?: boolean;
  searchable?: boolean;
  title?: string;
  desktopPlacement?: ComboboxProps["desktopPlacement"];
  desktopMinWidth?: number;
  addHostTestID?: string;
  hostOptionTestID?: (serverId: string) => string;
  children: ReactNode;
}

export function HostPicker({
  hosts,
  value,
  onSelect,
  open,
  onOpenChange,
  anchorRef,
  restoreFocusRef,
  includeAllHost,
  includeAddHost,
  onAddHost,
  onManageHosts,
  includeEnableBuiltInDaemon,
  onEnableBuiltInDaemon,
  searchable,
  title,
  desktopPlacement = "bottom-start",
  desktopMinWidth = DEFAULT_DESKTOP_MIN_WIDTH,
  addHostTestID,
  hostOptionTestID,
  children,
}: HostPickerProps): ReactElement {
  const { t } = useTranslation();
  const localServerId = useLocalDaemonServerId();
  const allHostProfiles = useHosts();
  const orderedHosts = useMemo(
    () => orderHostsLocalFirst(hosts, localServerId),
    [hosts, localServerId],
  );

  const appearanceByServerId = useMemo(() => {
    const map = new Map<string, HostAppearance>();
    for (const profile of allHostProfiles) {
      map.set(profile.serverId, profile.appearance);
    }
    return map;
  }, [allHostProfiles]);

  useEffect(() => {
    if (!open) return;
    getHostRuntimeStore().refreshActiveLatencies(orderedHosts.map((host) => host.serverId));
  }, [open, orderedHosts]);

  const options = useMemo(() => {
    const hostOptions = orderedHosts.map((host) => ({ id: host.serverId, label: host.label }));
    if (includeAllHost) {
      hostOptions.unshift({ id: ALL_HOSTS_OPTION_ID, label: t("sidebar.display.hostFilter.all") });
    }
    if (includeAddHost) {
      hostOptions.push({ id: ADD_HOST_OPTION_ID, label: t("settings.addHost") });
    }
    if (includeEnableBuiltInDaemon) {
      hostOptions.push({
        id: ENABLE_BUILT_IN_DAEMON_OPTION_ID,
        label: t("settings.enableBuiltInDaemon"),
      });
    }
    return hostOptions;
  }, [orderedHosts, includeAllHost, includeAddHost, includeEnableBuiltInDaemon, t]);

  let firstActionOptionId: string | null = null;
  if (includeAddHost) {
    firstActionOptionId = ADD_HOST_OPTION_ID;
  } else if (includeEnableBuiltInDaemon) {
    firstActionOptionId = ENABLE_BUILT_IN_DAEMON_OPTION_ID;
  }

  const isSearchable = searchable === true && orderedHosts.length > SEARCHABLE_THRESHOLD;
  const resolvedTitle = title ?? t("sidebar.actions.hosts");

  const handleSelect = useCallback(
    (id: string) => {
      if (id === ADD_HOST_OPTION_ID) {
        onOpenChange(false);
        onAddHost?.();
        return;
      }
      if (id === ENABLE_BUILT_IN_DAEMON_OPTION_ID) {
        onOpenChange(false);
        onEnableBuiltInDaemon?.();
        return;
      }
      onSelect(id);
      onOpenChange(false);
    },
    [onAddHost, onEnableBuiltInDaemon, onOpenChange, onSelect],
  );

  const handleManageHosts = useCallback(() => {
    onOpenChange(false);
    onManageHosts?.();
  }, [onManageHosts, onOpenChange]);

  const manageHostsAction = useMemo(
    () => (onManageHosts ? <ManageHostsButton onPress={handleManageHosts} /> : null),
    [handleManageHosts, onManageHosts],
  );

  const renderOption = useCallback<RenderHostOption>(
    ({ option, selected, active, onPress }) => {
      if (option.id === ALL_HOSTS_OPTION_ID) {
        return (
          <AllHostsOption
            active={active}
            selected={selected}
            onPress={onPress}
            testID={hostOptionTestID?.(option.id)}
          />
        );
      }
      if (option.id === ADD_HOST_OPTION_ID) {
        return (
          <ActionOptionRow
            kind="add"
            active={active}
            showDivider={firstActionOptionId === ADD_HOST_OPTION_ID && orderedHosts.length > 0}
            onPress={onPress}
            testID={addHostTestID}
            trailingAction={manageHostsAction}
          />
        );
      }
      if (option.id === ENABLE_BUILT_IN_DAEMON_OPTION_ID) {
        return (
          <ActionOptionRow
            kind="enableBuiltInDaemon"
            active={active}
            showDivider={
              firstActionOptionId === ENABLE_BUILT_IN_DAEMON_OPTION_ID && orderedHosts.length > 0
            }
            onPress={onPress}
          />
        );
      }
      const appearance = appearanceByServerId.get(option.id) ?? defaultHostAppearance();
      return (
        <HostPickerOption
          serverId={option.id}
          label={option.label}
          appearance={appearance}
          selected={selected}
          active={active}
          onPress={onPress}
          testID={hostOptionTestID?.(option.id)}
        />
      );
    },
    [
      addHostTestID,
      appearanceByServerId,
      firstActionOptionId,
      hostOptionTestID,
      manageHostsAction,
      orderedHosts.length,
    ],
  );

  return (
    <>
      {children}
      <Combobox
        options={options}
        value={value}
        onSelect={handleSelect}
        renderOption={renderOption}
        searchable={isSearchable}
        searchPlaceholder={t("sidebar.host.searchPlaceholder")}
        title={resolvedTitle}
        open={open}
        onOpenChange={onOpenChange}
        anchorRef={anchorRef}
        restoreFocusRef={restoreFocusRef}
        desktopPlacement={desktopPlacement}
        desktopMinWidth={desktopMinWidth}
      />
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  rowEnvelope: {
    position: "relative",
  },
  // Shared leading rail: the status dot on host rows and the '+' / All hosts glyph share one
  // centered 16px column aligned to the first line's 18px line-height.
  leadingRailSlot: {
    width: LEADING_RAIL_SIZE,
    height: isIOS ? 22 : 18,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  hostRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: theme.spacing[2],
    marginHorizontal: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: isIOS ? theme.spacing[3] : theme.spacing[2],
    borderRadius: isIOS ? theme.borderRadius["2xl"] : theme.borderRadius.md,
    ...(isIOS ? { minHeight: 50, borderCurve: "continuous" as const } : {}),
  },
  rowHighlighted: {
    backgroundColor: theme.colors.surfaceSelected,
  },
  hostBody: {
    flex: 1,
    minWidth: 0,
    gap: isIOS ? theme.spacing[1] : 2,
  },
  hostHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
  },
  hostGlyph: {
    flexShrink: 0,
  },
  hostName: {
    flex: 1,
    minWidth: 0,
    fontSize: isIOS ? theme.fontSize.lg : theme.fontSize.base,
    lineHeight: isIOS ? theme.fontSize.lg + 5 : 18,
    color: theme.colors.foreground,
  },
  hostNameMuted: {
    color: theme.colors.foregroundMuted,
  },
  hostTrailing: {
    flexDirection: "row",
    alignItems: "center",
    height: isIOS ? 22 : 18,
    gap: theme.spacing[2],
    flexShrink: 0,
  },
  actionSectionDivider: {
    height: isIOS ? StyleSheet.hairlineWidth : theme.borderWidth[1],
    ...(isIOS ? { marginHorizontal: theme.spacing[3] } : {}),
    backgroundColor: theme.colors.border,
    marginVertical: theme.spacing[1],
  },
  actionLine: {
    flexDirection: "row",
    alignItems: "center",
  },
  actionLineMain: {
    flex: 1,
    minWidth: 0,
  },
  // The row margin plus the row padding: where the latency labels above end.
  manageHostsSlot: {
    paddingLeft: theme.spacing[1],
    paddingRight: theme.spacing[1] + theme.spacing[2],
  },
  manageHostsButton: {
    margin: MANAGE_HOSTS_HANG,
  },
  actionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    marginHorizontal: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[2],
    borderRadius: isIOS ? theme.borderRadius["2xl"] : theme.borderRadius.md,
    ...(isIOS ? { minHeight: 50, borderCurve: "continuous" as const } : {}),
  },
  actionLabel: {
    flex: 1,
    minWidth: 0,
    fontSize: isIOS ? theme.fontSize.lg : theme.fontSize.base,
    lineHeight: isIOS ? theme.fontSize.lg + 5 : 18,
    color: theme.colors.foreground,
  },
}));
