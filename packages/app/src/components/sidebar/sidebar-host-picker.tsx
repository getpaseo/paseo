import { type ReactElement, type ReactNode, type RefObject } from "react";
import type { View } from "react-native";
import { HostPicker } from "@/components/hosts/host-picker";
import { useHosts } from "@/runtime/host-runtime";

function sidebarHostOptionTestID(serverId: string): string {
  return `sidebar-host-row-${serverId}`;
}

/**
 * The sidebar's Hosts picker: each host with its connection and latency, Add host and Manage
 * hosts. Picking a host opens its settings. The opener owns the open state and the anchor.
 */
export function SidebarHostPicker({
  label,
  open,
  onOpenChange,
  anchorRef,
  onAddHost,
  onManageHosts,
  onOpenHostSettings,
  children,
}: {
  label: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  anchorRef: RefObject<View | null>;
  onAddHost: () => void;
  onManageHosts: () => void;
  onOpenHostSettings: (serverId: string) => void;
  /** The trigger, when the picker has one of its own. */
  children?: ReactNode;
}): ReactElement {
  const hosts = useHosts();
  return (
    <HostPicker
      hosts={hosts}
      value=""
      onSelect={onOpenHostSettings}
      open={open}
      onOpenChange={onOpenChange}
      anchorRef={anchorRef}
      includeAddHost
      onAddHost={onAddHost}
      onManageHosts={onManageHosts}
      showActiveConnection
      searchable
      title={label}
      desktopPlacement="top-start"
      desktopMinWidth={328}
      addHostTestID="sidebar-host-add"
      hostOptionTestID={sidebarHostOptionTestID}
    >
      {children}
    </HostPicker>
  );
}
