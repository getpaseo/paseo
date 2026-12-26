import { expect, it } from "vitest";
import { describeSignIn, type SignInStatus } from "./sign-in-status.js";

// Access control on without an invite-only relay cannot happen: turning it on closes the relay too.
const CASES: [boolean, boolean, boolean, SignInStatus][] = [
  [false, false, false, "not_required"],
  [false, false, true, "not_required_on_direct"],
  [false, true, true, "invite_required"],
  [true, false, false, "password_or_invite_required"],
  [true, false, true, "password_or_invite_required"],
  [true, true, true, "password_or_invite_required"],
];

it.each(CASES)(
  "host password %s, access control %s, invite-only relay %s: %s",
  (hostPassword, accessControl, relayInviteOnly, status) => {
    expect(describeSignIn({ hostPassword, accessControl, relayInviteOnly })).toBe(status);
  },
);
