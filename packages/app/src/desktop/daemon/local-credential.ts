import { localListenOfHostTarget, parseHostTarget } from "@getpaseo/protocol/host-target";
import { hostConnectionUri, type HostConnection } from "@/types/host-connection";
import { getDesktopHost } from "@/desktop/host";

// Desktop main checks that this target matches the live desktop-managed daemon.
// A plain browser has no bridge and falls back to its saved host password.
export async function readDesktopManagedLocalCredential(
  host: { serverId: string; connection: HostConnection },
  invoke: (listen: string) => Promise<unknown> = async (listen) =>
    getDesktopHost()?.invoke?.("desktop_local_credential", { listen }),
): Promise<string | undefined> {
  const uri = hostConnectionUri(host.connection, host.serverId);
  const listen = uri ? localListenOfHostTarget(parseHostTarget(uri)) : null;
  if (!listen) return undefined;
  const credential = await invoke(listen);
  return typeof credential === "string" ? credential : undefined;
}
