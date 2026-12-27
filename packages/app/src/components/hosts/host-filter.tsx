import { useCallback, useMemo, useRef, useState, type ReactElement } from "react";
import { Text, View } from "react-native";
import Server from "lucide-react-native/icons/server";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { ComboboxTrigger, type ComboboxTriggerState } from "@/components/ui/combobox-trigger";
import { mapLayout } from "@/components/ui/control-sizing";
import { HostStatusIcon } from "@/hosts/host-status-icon";
import { isIOS } from "@/constants/platform";
import { density } from "@/styles/density";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import {
  ALL_HOSTS_OPTION_ID,
  getHostPickerLabel,
  HostPicker,
  type HostPickerHost,
} from "@/components/hosts/host-picker";

const ThemedServer = withUnistyles(Server);
// The height a hung trigger keeps: one line of its base-size label.
const LABEL_LINE = 20;
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

export interface HostFilterProps {
  hosts: readonly HostPickerHost[];
  selectedHost: string;
  onSelectHost: (serverId: string) => void;
  /**
   * Offer "All hosts". Off for a surface that acts on exactly one host's data — the label
   * manager edits a single host's catalog, so "all" is not an answer it could carry out.
   */
  includeAllHost?: boolean;
  /**
   * Hang the trigger into the surrounding padding, for a trigger that leads a column such as a
   * modal body: its leading glyph's ink sits on the content rail and it adds only a label line to
   * the column, so the column's own gap sets the rhythm. The frame still grows outward on hover.
   * `"end"` hangs a trigger that ends a row, so its chevron sits on the trailing rail.
   */
  hang?: boolean | "end";
  triggerTestID?: string;
  hostOptionTestID?: (serverId: string) => string;
}

/**
 * The "All hosts / <host>" host picker shared by History, Schedules, Usage, the label manager and
 * plugin screens: an anchored HostPicker, hidden by the caller when only one host exists. Without
 * `includeAllHost` it picks the one host a surface shows. Its trigger is the Settings host
 * trigger; a long host name truncates instead of pushing the row.
 */
export function HostFilter({
  hosts,
  selectedHost,
  onSelectHost,
  includeAllHost = true,
  hang = false,
  triggerTestID,
  hostOptionTestID,
}: HostFilterProps): ReactElement {
  const [isFilterOpen, setIsFilterOpen] = useState(false);
  const filterAnchorRef = useRef<View>(null);

  const selectedHostLabel = useMemo(
    () => getHostPickerLabel(hosts, selectedHost, { includeAllHost }),
    [hosts, includeAllHost, selectedHost],
  );

  const handleFilterOpen = useCallback(() => setIsFilterOpen(true), []);
  const showsAllHosts = selectedHost === ALL_HOSTS_OPTION_ID;
  const slotStyle = useMemo(
    () => [
      styles.triggerSlot,
      hang && styles.triggerSlotHang,
      hang === true && styles.glyphHang,
      hang === "end" && styles.chevronHang,
    ],
    [hang],
  );

  const triggerStyle = useCallback(
    ({ pressed, hovered }: { pressed: boolean; hovered: boolean }) => [
      styles.trigger,
      hovered && styles.triggerHovered,
      pressed && styles.triggerPressed,
    ],
    [],
  );

  const renderTriggerContent = useCallback(
    ({ hovered, pressed }: ComboboxTriggerState) => (
      <>
        {showsAllHosts ? (
          <ThemedServer size={isIOS ? ICON_SIZE.md : ICON_SIZE.sm} uniProps={mutedColorMapping} />
        ) : (
          <HostStatusIcon
            serverId={selectedHost}
            size={isIOS ? "md" : "sm"}
            backdrop={hovered || pressed ? "surface2" : "surface0"}
          />
        )}
        <Text style={styles.label} numberOfLines={1}>
          {selectedHostLabel}
        </Text>
      </>
    ),
    [selectedHost, selectedHostLabel, showsAllHosts],
  );

  return (
    <HostPicker
      hosts={hosts}
      value={selectedHost}
      onSelect={onSelectHost}
      open={isFilterOpen}
      onOpenChange={setIsFilterOpen}
      anchorRef={filterAnchorRef}
      includeAllHost={includeAllHost}
      searchable={false}
      title="Filter by host"
      desktopPlacement="bottom-start"
      hostOptionTestID={hostOptionTestID}
    >
      <View style={slotStyle}>
        <ComboboxTrigger
          ref={filterAnchorRef}
          onPress={handleFilterOpen}
          style={triggerStyle}
          testID={triggerTestID}
          accessibilityRole="button"
          accessibilityLabel={`Filter: ${selectedHostLabel}`}
        >
          {renderTriggerContent}
        </ComboboxTrigger>
      </View>
    </HostPicker>
  );
}

const styles = StyleSheet.create((theme) => ({
  // A row around the trigger keeps it as wide as its label in a column, and centred like any other
  // item in a row.
  triggerSlot: {
    flexDirection: "row",
    flexShrink: 1,
    minWidth: 0,
    maxWidth: "100%",
  },
  // Hangs the frame's height down to a label line.
  triggerSlotHang: {
    marginVertical: mapLayout(density.tightRowHeight, (height) => (LABEL_LINE - height) / 2),
  },
  // Hangs the padding, so the leading glyph's box sits on the rail.
  glyphHang: {
    marginLeft: -theme.spacing[2],
  },
  chevronHang: {
    marginRight: -theme.spacing[2],
  },
  // The Settings host trigger: a borderless row that fills on hover and press.
  trigger: {
    flexShrink: 1,
    minWidth: 0,
    maxWidth: "100%",
    flexDirection: "row",
    alignItems: "center",
    minHeight: density.tightRowHeight,
    paddingVertical: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    borderRadius: isIOS ? theme.borderRadius.full : theme.borderRadius.lg,
  },
  triggerHovered: {
    backgroundColor: theme.colors.surface2,
  },
  triggerPressed: {
    backgroundColor: theme.colors.surface2,
  },
  label: {
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
  },
}));
