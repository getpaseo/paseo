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
  ) {
    super(message);
    this.name = "AccessError";
  }
}
