import { useTranslation } from "react-i18next";
import { useHosts } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";

/** What to call a host in a sheet about it: the name it has in this app, or its machine's name. */
export function useHostName(serverId: string): string {
  const { t } = useTranslation();
  const label = useHosts().find((host) => host.serverId === serverId)?.label;
  const hostname = useSessionStore((state) => state.sessions[serverId]?.serverInfo?.hostname);
  return label ?? hostname ?? t("devices.hosts.unnamed");
}
