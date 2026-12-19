import type { TFunction } from "i18next";
import type { InviteExpiry } from "./model";

/** `list` is a pending invite on the Devices screen; `share` is the invite just created. */
type ExpiryPlacement = "list" | "share";

const KEYS = {
  list: {
    minutes: "devices.access.inviteExpiresMinutes",
    hours: "devices.access.inviteExpiresHours",
    days: "devices.access.inviteExpiresDays",
  },
  share: {
    minutes: "devices.invite.expiresMinutes",
    hours: "devices.invite.expiresHours",
    days: "devices.invite.expiresDays",
  },
} as const;

export function inviteExpiryLabel(
  expiry: InviteExpiry,
  placement: ExpiryPlacement,
  t: TFunction,
): string {
  return t(KEYS[placement][expiry.unit], { count: expiry.count });
}
