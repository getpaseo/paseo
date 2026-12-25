import type { AccessPolicy } from "@getpaseo/protocol/access";
import {
  describeSignIn,
  signInRulesOf,
  type SignInStatus,
} from "@getpaseo/protocol/sign-in-status";

/** In the words of the app's Devices page (`devices.signIn.*`). */
const SIGN_IN_TEXT: Record<SignInStatus, string> = {
  password_or_invite_required: "host password or invite required: anyone with either can connect",
  invite_required: "invite required: only people you invite can connect",
  not_required_on_direct:
    "no sign-in required on direct connections: invite required over the relay",
  not_required: "no sign-in required: anyone who can reach this host can connect",
};

export function describeWhoCanConnect(
  policy: Pick<AccessPolicy, "mode" | "relayRequiresAuth">,
  hostPasswordConfigured: boolean,
): string {
  return SIGN_IN_TEXT[describeSignIn(signInRulesOf(policy, hostPasswordConfigured))];
}
