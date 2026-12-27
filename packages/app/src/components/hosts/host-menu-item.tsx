import { useCallback, useMemo, type ReactElement } from "react";
import { MenuItem } from "@/components/ui/menu";
import { HostStatusIcon } from "@/hosts/host-status-icon";
import { isIOS } from "@/constants/platform";

interface HostMenuItemProps {
  serverId: string;
  label: string;
  selected: boolean;
  onSelect: (serverId: string) => void;
  /** Off for a multi-select page, where choosing a host is one of several toggles. */
  closeOnSelect?: boolean;
  testID?: string;
  statusTestID?: string;
}

/** A host as a menu option: its resolved icon with live status dot leads, and the chosen host carries the check. */
export function HostMenuItem({
  serverId,
  label,
  selected,
  onSelect,
  closeOnSelect = true,
  testID,
  statusTestID,
}: HostMenuItemProps): ReactElement {
  const handleSelect = useCallback(() => onSelect(serverId), [onSelect, serverId]);
  const leading = useMemo(
    () => (
      <HostStatusIcon
        serverId={serverId}
        size={isIOS ? "md" : "sm"}
        density={isIOS}
        backdrop="surface1"
        statusTestID={statusTestID}
      />
    ),
    [serverId, statusTestID],
  );
  return (
    <MenuItem
      selected={selected}
      closeOnSelect={closeOnSelect}
      leading={leading}
      onSelect={handleSelect}
      testID={testID}
    >
      {label}
    </MenuItem>
  );
}
