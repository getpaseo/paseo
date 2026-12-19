import type { DaemonPermission } from "@getpaseo/protocol/daemon-permissions";

/** Hosts that omit permissions predate them and grant the connected owner everything. */
export function canManageAccess(permissions: readonly DaemonPermission[] | undefined): boolean {
  return permissions === undefined || permissions.includes("access.manage");
}
