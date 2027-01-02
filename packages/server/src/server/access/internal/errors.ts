import type { DaemonPermission } from "@getpaseo/protocol/messages";

export type AccessDenialRequirement =
  | { readonly kind: "any_permission"; readonly permissions: readonly DaemonPermission[] }
  | { readonly kind: "all_permissions"; readonly permissions: readonly DaemonPermission[] }
  | { readonly kind: "proven_device" }
  | { readonly kind: "owner_account" }
  | { readonly kind: "authenticated_account" }
  | { readonly kind: "scope" };

export type AccessErrorCode =
  | "permission_denied"
  | "policy_denied"
  | "invalid_input"
  | "account_not_found"
  | "credential_not_found"
  | "invitation_not_found"
  | "cannot_revoke_owner"
  | "account_revoked"
  | "invalid_avatar"
  | "device_key_conflict"
  | "host_pairing_conflict"
  | "not_saved";

export class AccessError extends Error {
  readonly code: AccessErrorCode;
  readonly denial?: AccessDenialRequirement;

  constructor(code: "permission_denied", message: string, denial: AccessDenialRequirement);
  constructor(code: Exclude<AccessErrorCode, "permission_denied">, message: string);
  constructor(code: AccessErrorCode, message: string, denial?: AccessDenialRequirement) {
    super(message);
    this.name = "AccessError";
    this.code = code;
    this.denial = denial;
  }
}
