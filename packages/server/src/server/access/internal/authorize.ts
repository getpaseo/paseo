import type { DaemonPermission } from "@getpaseo/protocol/messages";
import {
  assertPermissionsWithinCeiling,
  PermissionCeilingError,
} from "../../authorization/index.js";
import { AccessError } from "./errors.js";

interface PermissionHolder {
  permissions: readonly DaemonPermission[];
}

export function managesAccess(caller: PermissionHolder): boolean {
  return caller.permissions.includes("access.manage");
}

export function requireManagePermission(caller: PermissionHolder): void {
  if (!managesAccess(caller)) {
    throw new AccessError("permission_denied", "Operation requires access.manage permission", {
      kind: "any_permission",
      permissions: ["access.manage"],
    });
  }
}

/** The account a caller issues invitations and tokens as. They carry its authority. */
export function requireIssuingAccount(caller: PermissionHolder & { accountId?: string }): string {
  requireManagePermission(caller);
  if (!caller.accountId) {
    throw new AccessError("permission_denied", "Authenticated daemon account is required", {
      kind: "authenticated_account",
    });
  }
  return caller.accountId;
}

export function enforcePermissionCeiling(
  ceiling: readonly DaemonPermission[],
  requested: readonly DaemonPermission[],
): void {
  try {
    assertPermissionsWithinCeiling(requested, ceiling);
  } catch (error) {
    if (error instanceof PermissionCeilingError) {
      throw new AccessError("permission_denied", error.message, {
        kind: "all_permissions",
        permissions: error.missingPermissions,
      });
    }
    throw error;
  }
}
