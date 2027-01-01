import type { DaemonPermission } from "@getpaseo/protocol/daemon-permissions";

/** What a host's handshake says about the connected session's permissions. */
export interface ServerInfoPermissions {
  permissions?: readonly DaemonPermission[];
}

function hasDaemonPermission(
  serverInfo: ServerInfoPermissions | null | undefined,
  permission: DaemonPermission,
): boolean {
  // Before handshake we do not know what this session may manage.
  if (serverInfo == null) return false;
  // Connected hosts that omit permissions predate them and grant the connected owner everything.
  return serverInfo.permissions === undefined || serverInfo.permissions.includes(permission);
}

/** Whether the connected session may manage access, accounts, and saved devices. */
export function canManageAccess(serverInfo: ServerInfoPermissions | null | undefined): boolean {
  return hasDaemonPermission(serverInfo, "access.manage");
}

/** The same check for the daemon's own settings and plugins: Tailscale, relay, plugins. */
export function canManageDaemon(serverInfo: ServerInfoPermissions | null | undefined): boolean {
  return hasDaemonPermission(serverInfo, "daemon.manage");
}
