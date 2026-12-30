import { useStore } from "zustand";
import { useHosts } from "@/runtime/host-runtime";
import { settingsPresentation } from "./session";
import { resolveSettingsEntryRoute } from "./settings-place";

/** Where a wide window opens Settings: the last page the user was on. */
export function useSettingsEntryRoute(): string {
  const hosts = useHosts();
  const lastPage = useStore(settingsPresentation.store, (state) => state.lastPage);
  return resolveSettingsEntryRoute(lastPage, hosts);
}

/** The host whose Settings page the user was on last. It may no longer be saved. */
export function useLastSettingsServerId(): string | null {
  return useStore(settingsPresentation.store, (state) => state.lastServerId);
}
