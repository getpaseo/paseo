import { useCallback } from "react";
import { HostFilter } from "@/components/hosts/host-filter";
import { ALL_HOSTS_OPTION_ID } from "@/components/hosts/host-picker";
import type { PluginHost } from "./plugin-hosts";

/** Which host Plugins shows, null for every host. Left out by the caller with one configured host. */
export function PluginHostFilter({
  hosts,
  selected,
  includeAllHost = true,
  hang = true,
  onSelect,
}: {
  hosts: readonly PluginHost[];
  selected: string | null;
  includeAllHost?: boolean;
  /** `"end"` when the filter ends its row instead of leading it. */
  hang?: true | "end";
  onSelect(serverId: string | null): void;
}) {
  const select = useCallback(
    (option: string) => onSelect(option === ALL_HOSTS_OPTION_ID ? null : option),
    [onSelect],
  );
  return (
    <HostFilter
      hosts={hosts}
      selectedHost={selected ?? ALL_HOSTS_OPTION_ID}
      onSelectHost={select}
      includeAllHost={includeAllHost}
      hang={hang}
      triggerTestID="plugin-host-filter"
      hostOptionTestID={hostOptionTestID}
    />
  );
}

function hostOptionTestID(serverId: string) {
  return `plugin-host-filter-${serverId}`;
}
