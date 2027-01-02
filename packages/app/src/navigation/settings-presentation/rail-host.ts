import { useMemo } from "react";
import { useStore } from "zustand";
import { useHosts } from "@/runtime/host-runtime";
import { settingsPresentation } from "./session";
import { resolveHostEntryRoute, resolveRailHost } from "./settings-place";

export interface SettingsRailHost {
  /** The one host showing its pages in the rail, or null while every host is closed. */
  openServerId: string | null;
  open: (serverId: string) => void;
  close: () => void;
  /** Where the host opens when the user picks it in the rail. */
  entryRoute: (serverId: string, isOffline: boolean) => string;
}

export function useSettingsRailHost(): SettingsRailHost {
  const hosts = useHosts();
  const railHost = useStore(settingsPresentation.store, (state) => state.railHost);
  const lastHostPages = useStore(settingsPresentation.store, (state) => state.lastHostPages);
  return useMemo(
    () => ({
      openServerId: resolveRailHost(railHost, hosts),
      open: settingsPresentation.openRailHost,
      close: settingsPresentation.closeRailHost,
      entryRoute: (serverId, isOffline) =>
        resolveHostEntryRoute({ serverId, lastHostPages, isOffline }),
    }),
    [hosts, lastHostPages, railHost],
  );
}
