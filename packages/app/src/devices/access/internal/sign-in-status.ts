import type { AccessPolicy } from "@getpaseo/protocol/access";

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

export function signInRulesOf(
  policy: Pick<AccessPolicy, "mode" | "relayRequiresAuth">,
  hostPassword: boolean,
): SignInRules {
  return {
    hostPassword,
    accessControl: policy.mode === "protected",
    relayInviteOnly: policy.relayRequiresAuth,
  };
}

/** The routes that let in a device that brings nothing, as an owner. */
export function findOpenRoutes(rules: SignInRules): { direct: boolean; relay: boolean } {
  const direct = !rules.hostPassword && !rules.accessControl;
  return { direct, relay: direct && !rules.relayInviteOnly };
}

/**
 * What a device that brings nothing needs to connect. The Devices page shows it for the host as it
 * is, and a sheet shows it for the host as it will be after its change.
 */
export function describeSignIn(rules: SignInRules): SignInStatus {
  const open = findOpenRoutes(rules);
  if (open.relay) return "not_required";
  if (open.direct) return "not_required_on_direct";
  return rules.hostPassword ? "password_or_invite_required" : "invite_required";
}
