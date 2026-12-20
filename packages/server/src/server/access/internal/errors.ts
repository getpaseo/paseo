import type { DaemonPermission } from "@getpaseo/protocol/messages";

export type AccessDenialRequirement =
  | { readonly kind: "any_permission"; readonly permissions: readonly DaemonPermission[] }
  | { readonly kind: "all_permissions"; readonly permissions: readonly DaemonPermission[] }
  | { readonly kind: "proven_device" }
  | { readonly kind: "owner_account" };

export type AccessErrorCode =
  | "permission_denied"
  | "invalid_input"
  | "account_not_found"
  | "credential_not_found"
  | "invitation_not_found"
  | "cannot_revoke_owner"
  | "account_revoked"
  | "invalid_avatar"
  | "device_key_conflict";

export class AccessError extends Error {
  constructor(
    readonly code: AccessErrorCode,
    message: string,
    readonly denial?: AccessDenialRequirement,
  ) {
    super(message);
    this.name = "AccessError";
  }
}
