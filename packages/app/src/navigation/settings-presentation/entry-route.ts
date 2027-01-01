import { useStore } from "zustand";
import { useIsHostOffline } from "@/hosts/use-is-host-offline";
import { useHardwareKeyboardPresent } from "@/keyboard";
import { useHosts } from "@/runtime/host-runtime";
import { settingsPresentation } from "./session";
import { parseSettingsPlace, resolveSettingsEntryRoute } from "./settings-place";

/** Where a wide window opens Settings: the last page the user was on, while it still opens. */
export function useSettingsEntryRoute(): string {
  const hosts = useHosts();
  const lastPage = useStore(settingsPresentation.store, (state) => state.lastPage);
  const lastServerId = lastPage === null ? null : parseSettingsPlace(lastPage).serverId;
  const isHostOffline = useIsHostOffline(lastServerId ?? "");
  const hasKeyboard = useHardwareKeyboardPresent();
  return resolveSettingsEntryRoute({ lastPage, hosts, isHostOffline, hasKeyboard });
}

/** The host whose Settings page the user was on last. It may no longer be saved. */
export function useLastSettingsServerId(): string | null {
  return useStore(settingsPresentation.store, (state) => state.lastServerId);
}
