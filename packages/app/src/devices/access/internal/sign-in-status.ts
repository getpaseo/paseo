/** The host settings that decide what a new device needs. */
export interface SignInRules {
  hostPassword: boolean;
  /** Turning access control on also makes the relay invite-only, and nothing reverses that. */
  accessControl: boolean;
  relayInviteOnly: boolean;
}

export type SignInStatus =
  | "not_required"
  | "not_required_on_direct"
  | "invite_required"
  | "password_or_invite_required";

/**
 * What a device that brings nothing needs to connect. The Devices page shows it for the host as it
 * is, and a sheet shows it for the host as it will be after its change.
 */
export function describeSignIn(rules: SignInRules): SignInStatus {
  if (rules.hostPassword) return "password_or_invite_required";
  if (rules.accessControl) return "invite_required";
  if (rules.relayInviteOnly) return "not_required_on_direct";
  return "not_required";
}
